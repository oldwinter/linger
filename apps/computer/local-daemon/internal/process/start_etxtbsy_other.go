//go:build !unix

package process

func isETXTBSY(error) bool { return false }
