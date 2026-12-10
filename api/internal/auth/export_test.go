package auth

// SaturateArgon fills every argon2 slot and returns a func that frees them.
func SaturateArgon() (release func()) {
	n := cap(argonSem)
	for i := 0; i < n; i++ {
		argonSem <- struct{}{}
	}
	return func() {
		for i := 0; i < n; i++ {
			<-argonSem
		}
	}
}
