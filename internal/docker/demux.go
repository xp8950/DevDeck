package docker

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"devdeck/internal/logclean"
)

const maxLogLineBytes = 1 << 20 // 单条解码日志 1 MiB 上限保护

var streamNames = [3]string{
	1: "stdout",
	2: "stderr",
}

// splitTimestampAndLine 分离 Docker 日志行首输出的 RFC3339Nano 时间戳，
// 并清理正文中残留的 ANSI 转义符与回车符（不影响交互式 AttachExec 终端输出）。
func splitTimestampAndLine(raw string) (ts string, line string) {
	raw = strings.TrimRight(raw, "\r\n")
	if idx := strings.IndexByte(raw, ' '); idx > 10 && idx < 40 {
		candidate := raw[:idx]
		if _, err := time.Parse(time.RFC3339Nano, candidate); err == nil {
			ts = candidate
			raw = raw[idx+1:]
		}
	}
	cleaned := logclean.StripANSI(raw)
	if strings.IndexByte(cleaned, '\r') != -1 {
		cleaned = strings.ReplaceAll(cleaned, "\r", "")
	}
	return ts, cleaned
}

func emitLines(stream string, data []byte, emit func(LogEntry) error) error {
	for len(data) > 0 {
		idx := bytes.IndexByte(data, '\n')
		var chunk []byte
		if idx == -1 {
			chunk = data
			data = nil
		} else {
			chunk = data[:idx]
			data = data[idx+1:]
		}
		if len(chunk) == 0 && idx != -1 {
			continue
		}
		ts, line := splitTimestampAndLine(string(chunk))
		if err := emit(LogEntry{
			Stream:    stream,
			Timestamp: ts,
			Line:      line,
		}); err != nil {
			return err
		}
	}
	return nil
}

// StreamLogs 解码原始 TTY 流或 Docker 的 8 字节复用日志流。
func StreamLogs(r io.Reader, tty bool, emit func(LogEntry) error) error {
	if tty {
		return streamTTYLogs(r, emit)
	}
	return streamMultiplexedLogs(r, emit)
}

func streamTTYLogs(r io.Reader, emit func(LogEntry) error) error {
	br := bufio.NewReaderSize(r, 64*1024)
	var lineBuf []byte
	flush := func(skipEmpty bool) error {
		if len(lineBuf) == 0 {
			return nil
		}
		ts, text := splitTimestampAndLine(string(lineBuf))
		lineBuf = lineBuf[:0]
		if skipEmpty && ts == "" && text == "" {
			return nil
		}
		return emit(LogEntry{
			Stream:    "stdout",
			Timestamp: ts,
			Line:      text,
		})
	}
	for {
		frag, err := br.ReadSlice('\n')
		for len(frag) > 0 {
			rem := maxLogLineBytes - len(lineBuf)
			if len(frag) <= rem {
				lineBuf = append(lineBuf, frag...)
				frag = nil
			} else {
				lineBuf = append(lineBuf, frag[:rem]...)
				frag = frag[rem:]
			}
			// 达到单行上限时立即按 1 MiB 分片发出，不丢弃后续字节。
			if len(lineBuf) >= maxLogLineBytes {
				if emitErr := flush(false); emitErr != nil {
					return emitErr
				}
			}
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if err == nil {
			if emitErr := flush(true); emitErr != nil {
				return emitErr
			}
			continue
		}
		if emitErr := flush(true); emitErr != nil {
			return emitErr
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		return err
	}
}

func streamMultiplexedLogs(r io.Reader, emit func(LogEntry) error) error {
	header := make([]byte, 8)
	var pending [3][]byte // 下标 1=stdout，2=stderr

	for {
		if _, err := io.ReadFull(r, header); err != nil {
			if errors.Is(err, io.EOF) {
				for _, idx := range []int{1, 2} {
					if len(pending[idx]) > 0 {
						if emitErr := emitLines(streamNames[idx], pending[idx], emit); emitErr != nil {
							return emitErr
						}
					}
				}
				return nil
			}
			return err
		}

		bufIdx := 1
		if header[0] == 2 {
			bufIdx = 2
		}
		frameLen := binary.BigEndian.Uint32(header[4:8])
		if frameLen == 0 {
			continue
		}
		if uint64(frameLen) > uint64(maxLogLineBytes*8) {
			return fmt.Errorf("log frame too large: %d bytes", frameLen)
		}
		size := int(frameLen)

		payload := make([]byte, size)
		if _, err := io.ReadFull(r, payload); err != nil {
			return err
		}

		combined := append(pending[bufIdx], payload...)
		lastNL := bytes.LastIndexByte(combined, '\n')
		if lastNL == -1 {
			if len(combined) > maxLogLineBytes {
				for len(combined) > 0 {
					n := min(len(combined), maxLogLineBytes)
					if emitErr := emitLines(streamNames[bufIdx], combined[:n], emit); emitErr != nil {
						return emitErr
					}
					combined = combined[n:]
				}
				pending[bufIdx] = nil
			} else {
				pending[bufIdx] = combined
			}
			continue
		}

		complete := combined[:lastNL+1]
		rem := combined[lastNL+1:]
		if len(rem) > 0 {
			cp := make([]byte, len(rem))
			copy(cp, rem)
			pending[bufIdx] = cp
		} else {
			pending[bufIdx] = nil
		}
		if emitErr := emitLines(streamNames[bufIdx], complete, emit); emitErr != nil {
			return emitErr
		}
	}
}
