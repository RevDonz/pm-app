package mail

import "crypto/x509"

// UseImplicitTLSForTest makes s behave as on port 465 and trust pool.
func UseImplicitTLSForTest(s Sender, pool *x509.CertPool) {
	ss := s.(*smtpSender)
	ss.implicitTLS = true
	ss.rootCAs = pool
}

// DialForTest makes s connect to addr, whatever its host is, and trust pool.
func DialForTest(s Sender, addr string, pool *x509.CertPool) {
	ss := s.(*smtpSender)
	ss.dialAddr, ss.rootCAs = addr, pool
}

// HeloName exposes heloName.
var HeloName = heloName
