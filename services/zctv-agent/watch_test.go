package main

import (
	"strings"
	"testing"
)

// RFC 7616 §3.9.1's MD5 example.
func TestDigestAuth(t *testing.T) {
	www := `Digest realm="http-auth@example.org", qop="auth, auth-int", algorithm=MD5, nonce="7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v", opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS"`
	got := digestAuth(www, "GET", "/dir/index.html", "Mufasa", "Circle of Life", "f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ")
	if !strings.Contains(got, `response="8ca523f5e9506fed4657c9700eebdbec"`) {
		t.Fatal(got)
	}
}
