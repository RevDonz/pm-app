package mail

import "crypto/x509"

// UseImplicitTLSForTest makes s behave as on port 465 and trust pool.
func UseImplicitTLSForTest(s Sender, pool *x509.CertPool) {
	ss := s.(*smtpSender)
	ss.implicitTLS = true
	ss.rootCAs = pool
}
