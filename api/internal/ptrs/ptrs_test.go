package ptrs

import "testing"

func TestEqual(t *testing.T) {
	a, b, c := "x", "x", "y"
	cases := []struct {
		x, y *string
		want bool
	}{{nil, nil, true}, {&a, nil, false}, {nil, &a, false}, {&a, &b, true}, {&a, &c, false}}
	for i, tc := range cases {
		if got := Equal(tc.x, tc.y); got != tc.want {
			t.Errorf("case %d: Equal = %v, want %v", i, got, tc.want)
		}
	}
}
