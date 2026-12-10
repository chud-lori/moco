package auth

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/argon2"
)

const (
	argonTime    uint32 = 1
	argonMemory  uint32 = 64 * 1024
	argonThreads uint8  = 4
	argonKeyLen  uint32 = 32
	saltLen             = 16
)

// hashSlots caps concurrent Argon2 runs, since each allocates argonMemory KiB.
var hashSlots = make(chan struct{}, 2)

// slotWait bounds how long a request queues for a hash slot before giving up.
var slotWait = 3 * time.Second

// ErrBusy means every hash slot stayed taken until the wait or the request ended.
var ErrBusy = errors.New("password hashing is busy")

func idKey(ctx context.Context, password, salt []byte, timeCost, memory uint32, threads uint8, keyLen uint32) ([]byte, error) {
	timer := time.NewTimer(slotWait)
	defer timer.Stop()
	select {
	case hashSlots <- struct{}{}:
	case <-ctx.Done():
		return nil, ErrBusy
	case <-timer.C:
		return nil, ErrBusy
	}
	defer func() { <-hashSlots }()
	return argon2.IDKey(password, salt, timeCost, memory, threads, keyLen), nil
}

func HashPassword(ctx context.Context, password string) (string, error) {
	salt := make([]byte, saltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}

	hash, err := idKey(ctx, []byte(password), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	if err != nil {
		return "", err
	}

	return fmt.Sprintf(
		"$argon2id$v=19$m=%d,t=%d,p=%d$%s$%s",
		argonMemory,
		argonTime,
		argonThreads,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(hash),
	), nil
}

// VerifyPassword reports a mismatch as false with a nil error; the error is only ErrBusy.
func VerifyPassword(ctx context.Context, encodedHash, password string) (bool, error) {
	parts := strings.Split(encodedHash, "$")
	if len(parts) != 6 || parts[1] != "argon2id" {
		return false, nil
	}

	var memory uint32
	var timeCost uint32
	var threads uint8

	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &memory, &timeCost, &threads); err != nil {
		return false, nil
	}

	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil {
		return false, nil
	}

	expected, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil {
		return false, nil
	}

	hash, err := idKey(ctx, []byte(password), salt, timeCost, memory, threads, uint32(len(expected)))
	if err != nil {
		return false, err
	}
	return subtle.ConstantTimeCompare(hash, expected) == 1, nil
}

func PasswordLooksValid(password string) error {
	if len(password) < 10 {
		return fmt.Errorf("password must be at least %s characters", strconv.Itoa(10))
	}
	return nil
}
