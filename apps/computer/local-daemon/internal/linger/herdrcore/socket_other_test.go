//go:build !unix

package herdrcore

func hostAllowsUPGSocketGroupWrite(_ string) bool {
	return false
}
