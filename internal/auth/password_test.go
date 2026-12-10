package auth

import (
	"testing"
	"time"
)

func TestHashConcurrencyIsCapped(t *testing.T) {
	for i := 0; i < cap(hashSlots); i++ {
		hashSlots <- struct{}{}
	}
	done := make(chan struct{})
	go func() {
		_, _ = HashPassword("verysecurepass")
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

func TestHashAndVerifyRoundTrip(t *testing.T) {
	hash, err := HashPassword("verysecurepass")
	if err != nil {
		t.Fatalf("hash: %v", err)
	}
	if !VerifyPassword(hash, "verysecurepass") || VerifyPassword(hash, "other-password") {
		t.Fatal("verify mismatch")
	}
}
