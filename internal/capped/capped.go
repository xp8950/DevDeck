// Package capped 为子进程和 SSH 输出提供并发安全的有界缓冲区。
package capped

import (
	"bytes"
	"sync"
	"unicode/utf8"
)

const truncMarker = "\n...[输出已截断]"

// Buffer 最多记录写入的前 max 字节，超出时追加截断标记。
type Buffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	max       int
	truncated bool
}

// New 返回上限为 max 字节的 Buffer。
func New(max int) *Buffer {
	return &Buffer{max: max}
}

// Write 在剩余字节额度内追加写入，且不截断 UTF-8 字符边界。
func (b *Buffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.max <= 0 {
		if len(p) > 0 {
			b.truncated = true
		}
		return len(p), nil
	}
	if !b.truncated && b.buf.Len() < b.max {
		rem := b.max - b.buf.Len()
		if len(p) > rem {
			cut := rem
			for cut > 0 && !utf8.RuneStart(p[cut]) {
				cut--
			}
			// 若跨 Write 边界恰好把上一个多字节 UTF-8 字符拆断，裁去缓冲末尾残留的起始字节。
			if cut == 0 && b.buf.Len() > 0 && !utf8.RuneStart(p[0]) {
				cur := b.buf.Bytes()
				trim := len(cur)
				for trim > 0 && len(cur)-trim < 3 && !utf8.RuneStart(cur[trim-1]) {
					trim--
				}
				if trim > 0 && !utf8.FullRune(cur[trim-1:]) {
					b.buf.Truncate(trim - 1)
				}
			}
			_, _ = b.buf.Write(p[:cut])
			b.truncated = true
		} else {
			_, _ = b.buf.Write(p)
		}
	} else if len(p) > 0 {
		b.truncated = true
	}
	return len(p), nil
}

// String 返回已捕获的文本；若输出超出 max 则附加截断标记。
func (b *Buffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.truncated {
		return b.buf.String() + truncMarker
	}
	return b.buf.String()
}
