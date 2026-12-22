// Package store 将加密后的远程 SSH 主机配置持久化到本地磁盘。
package store

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const keyFileName = ".key"

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// ValidateKeyFile 校验 raw 是否包含有效的 Base64 编码 32 字节 AES-256 密钥。
func ValidateKeyFile(raw []byte) error {
	decoded, err := base64.StdEncoding.DecodeString(string(raw))
	if err != nil {
		return err
	}
	if len(decoded) != 32 {
		return fmt.Errorf("invalid encryption key length: got %d bytes", len(decoded))
	}
	return nil
}

func loadOrCreateKey(dir string) ([]byte, error) {
	keyPath := filepath.Join(dir, keyFileName)
	raw, err := os.ReadFile(keyPath)
	if err == nil {
		if err := ValidateKeyFile(raw); err != nil {
			return nil, fmt.Errorf("密钥文件无效 (%s): %w", keyPath, err)
		}
		return base64.StdEncoding.DecodeString(string(raw))
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, err
	}
	tmp := keyPath + ".tmp"
	if err := os.WriteFile(tmp, []byte(base64.StdEncoding.EncodeToString(key)), 0o600); err != nil {
		return nil, err
	}
	if err := os.Rename(tmp, keyPath); err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	return key, nil
}

func encryptString(key []byte, plaintext string) (string, error) {
	if plaintext == "" {
		return "", nil
	}
	gcm, err := newGCM(key)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(gcm.Seal(nonce, nonce, []byte(plaintext), nil)), nil
}

func encryptIfSet(key []byte, current, next string) (string, error) {
	if next == "" {
		return current, nil
	}
	return encryptString(key, next)
}

func decryptString(key []byte, encoded string) (string, error) {
	if encoded == "" {
		return "", nil
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", err
	}
	gcm, err := newGCM(key)
	if err != nil {
		return "", err
	}
	nonceSize := gcm.NonceSize()
	if len(raw) < nonceSize {
		return "", errors.New("ciphertext too short")
	}
	plain, err := gcm.Open(nil, raw[:nonceSize], raw[nonceSize:], nil)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}
