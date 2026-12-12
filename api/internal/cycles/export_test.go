package cycles

// VelocityCacheLen is the number of velocity entries in c (tests only).
func VelocityCacheLen(c *ProgressCache) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.vel)
}

// ProgressCacheLen is the number of progress entries in c (tests only).
func ProgressCacheLen(c *ProgressCache) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.m)
}
