package auth

import (
	"context"
	"errors"
	"testing"
	"time"
)

func fillHashSlots() {
	for i := 0; i < cap(hashSlots); i++ {
		hashSlots <- struct{}{}
	}
}

func drainHashSlots() {
	for i := 0; i < cap(hashSlots); i++ {
		<-hashSlots
	}
}

func TestHashConcurrencyIsCapped(t *testing.T) {
	fillHashSlots()
	done := make(chan struct{})
	go func() {
		_, _ = HashPassword(context.Background(), "verysecurepass")
		close(done)
	}()
	select {
	case <-done:
		t.Fatal("hash ran while every slot was taken")
	case <-time.After(200 * time.Millisecond):
	}
	<-hashSlots
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("hash did not run after a slot was freed")
	}
	for i := 1; i < cap(hashSlots); i++ {
		<-hashSlots
	}
}

func TestHashGivesUpWhenSlotsStayTaken(t *testing.T) {
	fillHashSlots()
	defer drainHashSlots()

	prev := slotWait
	slotWait = 50 * time.Millisecond
	defer func() { slotWait = prev }()
	if _, err := HashPassword(context.Background(), "verysecurepass"); !errors.Is(err, ErrBusy) {
		t.Fatalf("err = %v, want ErrBusy", err)
	}
}

func TestVerifyHonoursCancelledContext(t *testing.T) {
	hash, err := HashPassword(context.Background(), "verysecurepass")
	if err != nil {
		t.Fatalf("hash: %v", err)
	}
	fillHashSlots()
	defer drainHashSlots()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	if ok, err := VerifyPassword(ctx, hash, "verysecurepass"); ok || !errors.Is(err, ErrBusy) {
		t.Fatalf("verify = %v, %v; want false, ErrBusy", ok, err)
	}
	if time.Since(start) > time.Second {
		t.Fatal("a cancelled request must not wait for a slot")
	}
}

func TestHashAndVerifyRoundTrip(t *testing.T) {
	ctx := context.Background()
	hash, err := HashPassword(ctx, "verysecurepass")
	if err != nil {
		t.Fatalf("hash: %v", err)
	}
	ok, err := VerifyPassword(ctx, hash, "verysecurepass")
	if err != nil || !ok {
		t.Fatalf("verify right password = %v, %v", ok, err)
	}
	if ok, _ := VerifyPassword(ctx, hash, "other-password"); ok {
		t.Fatal("verify accepted the wrong password")
	}
}
