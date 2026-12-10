package testutil

import (
	"context"
	"sync"
)

// SentMail is one message recorded by FakeSender.
type SentMail struct {
	To, Subject, HTML, Text string
}

// FakeSender records messages instead of sending them. Set Err to make Send fail.
type FakeSender struct {
	mu   sync.Mutex
	sent []SentMail
	err  error
	// OnSend, if set, is called at the start of every Send before anything is
	// recorded (it may block). Set it before the sender is used.
	OnSend func()
}

// Send records the message, or returns the configured error without recording.
func (f *FakeSender) Send(_ context.Context, to, subject, html, text string) error {
	if f.OnSend != nil {
		f.OnSend()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return f.err
	}
	f.sent = append(f.sent, SentMail{To: to, Subject: subject, HTML: html, Text: text})
	return nil
}

// SetErr makes subsequent Send calls fail with err (nil restores success).
func (f *FakeSender) SetErr(err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.err = err
}

// Sent returns a copy of the recorded messages.
func (f *FakeSender) Sent() []SentMail {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]SentMail(nil), f.sent...)
}
