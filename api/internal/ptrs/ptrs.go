// Package ptrs holds tiny helpers for optional (pointer) values.
package ptrs

// Equal reports whether a and b are both nil, or both set to equal values.
func Equal[T comparable](a, b *T) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}
