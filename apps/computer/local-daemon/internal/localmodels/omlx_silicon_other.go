//go:build !darwin

package localmodels

func detectHostCPUBrandString() string {
	return ""
}
