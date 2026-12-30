package localvault

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

type rootDirIdentity struct {
	valid       bool
	volumeOrDev uint64
	indexHigh   uint64
	indexLow    uint64
}

type rootVerifyConfig struct {
	expectedCanonical string
	expectedID        rootDirIdentity
	policyOpt         *MountValidationOptions
	allowRootSymlink  bool
}

func toUint64ID[T ~int32 | ~int64 | ~uint32 | ~uint64](v T) uint64 {
	return uint64(v)
}

func classifyWindowsOpenedRootHandle(fileType, fileAttributes, volSerial, indexHigh, indexLow uint32) (rootDirIdentity, error) {
	if fileType != winFileTypeDisk {
		return rootDirIdentity{}, errors.New("opened vault root handle is not a disk directory")
	}
	if fileAttributes&winFileAttrDirectory == 0 {
		return rootDirIdentity{}, errors.New("opened vault root handle is not a directory")
	}
	if fileAttributes&(winFileAttrReparsePoint|winFileAttrDevice) != 0 {
		return rootDirIdentity{}, errors.New("opened vault root handle is a reparse point or device")
	}
	return rootDirIdentity{
		valid:       true,
		volumeOrDev: toUint64ID(volSerial),
		indexHigh:   toUint64ID(indexHigh),
		indexLow:    toUint64ID(indexLow),
	}, nil
}

// openVerifiedVaultRoot validates rootPath before opening os.OpenRoot, then
// inspects the opened root directory handle itself (fstat on Unix; GetFileType,
// GetFileInformationByHandle, and GetFinalPathNameByHandle on Windows) and
// re-checks post-open Lstat identity so replacing the vault root directory with
// a symlink, NTFS junction, reparse point, or different directory inode fails
// closed without a path-validate-then-reopen TOCTOU gap.
func openVerifiedVaultRoot(rootPath string, cfg rootVerifyConfig) (*os.Root, string, rootDirIdentity, error) {
	if rootPath == "" || len(rootPath) > MaxVaultPathLength || hasControlChars(rootPath) {
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Vault path is invalid.", http.StatusBadRequest)
	}
	if strings.HasPrefix(rootPath, `\\`) || strings.HasPrefix(rootPath, "//") {
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Network UNC paths are not allowed for local vaults.", http.StatusBadRequest)
	}
	if !filepath.IsAbs(rootPath) {
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Vault path must be an absolute directory path.", http.StatusBadRequest)
	}

	cleanRaw := filepath.Clean(rootPath)
	preInfo, preErr := os.Lstat(cleanRaw)
	if preErr != nil {
		if errors.Is(preErr, os.ErrNotExist) {
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Vault directory does not exist.", http.StatusBadRequest)
		}
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, describeSafeFSError(preErr, "Cannot inspect vault directory"), http.StatusBadRequest)
	}
	if !cfg.allowRootSymlink {
		if isMountEntryLinkOrReparse(cleanRaw, preInfo) {
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Vault root must not be a symlink, junction, or reparse point.", http.StatusForbidden)
		}
		if !preInfo.IsDir() {
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Vault root must be a directory.", http.StatusBadRequest)
		}
		if err := rejectMountAncestorsLinkOrReparse(cleanRaw); err != nil {
			return nil, "", rootDirIdentity{}, err
		}
	} else {
		if isNonSymlinkReparsePoint(cleanRaw, preInfo) {
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Vault root must not be a junction or reparse point.", http.StatusForbidden)
		}
		if preInfo.Mode()&os.ModeSymlink == 0 && !preInfo.IsDir() {
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Vault root must be a directory.", http.StatusBadRequest)
		}
	}

	canonical, evalErr := filepath.EvalSymlinks(cleanRaw)
	if evalErr != nil {
		if errors.Is(evalErr, os.ErrNotExist) {
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Vault directory does not exist.", http.StatusBadRequest)
		}
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(evalErr, "Cannot resolve vault directory"), http.StatusForbidden)
	}
	canonical = filepath.Clean(canonical)
	if finalPath, finalErr := resolveFinalMountRootPath(cleanRaw); finalErr != nil {
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(finalErr, "Cannot resolve vault directory"), http.StatusForbidden)
	} else if finalPath != "" {
		if strings.HasPrefix(finalPath, `\\`) || strings.HasPrefix(finalPath, "//") {
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Network UNC paths are not allowed for local vaults.", http.StatusBadRequest)
		}
		canonical = filepath.Clean(finalPath)
	}
	if strings.HasPrefix(canonical, `\\`) || strings.HasPrefix(canonical, "//") {
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Network UNC paths are not allowed for local vaults.", http.StatusBadRequest)
	}
	if cfg.expectedCanonical != "" && !sameHostPath(canonical, cfg.expectedCanonical) {
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Mounted vault root changed.", http.StatusForbidden)
	}
	if cfg.policyOpt != nil {
		if err := checkPolicyPath(canonical, *cfg.policyOpt); err != nil {
			return nil, "", rootDirIdentity{}, err
		}
	}

	canonPreInfo, canonErr := os.Lstat(canonical)
	if canonErr != nil || isMountEntryLinkOrReparse(canonical, canonPreInfo) || !canonPreInfo.IsDir() {
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Vault root must be a real non-reparse directory.", http.StatusForbidden)
	}
	if !cfg.allowRootSymlink && !os.SameFile(preInfo, canonPreInfo) {
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Vault root directory changed during validation.", http.StatusForbidden)
	}
	preID, hasPreID := dirIdentityFromFileInfo(canonPreInfo)

	root, openErr := os.OpenRoot(canonical)
	if openErr != nil {
		if errors.Is(openErr, os.ErrNotExist) {
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Vault directory does not exist.", http.StatusBadRequest)
		}
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, describeSafeFSError(openErr, "Cannot open vault root"), http.StatusInternalServerError)
	}

	dirFile, dirErr := root.Open(".")
	if dirErr != nil {
		_ = root.Close()
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(dirErr, "Cannot verify opened vault root"), http.StatusForbidden)
	}
	openedID, openedFinalPath, openedInfo, inspectErr := inspectOpenedRootDirHandle(dirFile)
	_ = dirFile.Close()
	if inspectErr != nil || !openedID.valid {
		_ = root.Close()
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Vault root directory handle verification failed.", http.StatusForbidden)
	}
	if hasPreID && (openedID != preID || !os.SameFile(canonPreInfo, openedInfo)) {
		_ = root.Close()
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Vault root directory changed while opening.", http.StatusForbidden)
	}
	if openedFinalPath != "" {
		if strings.HasPrefix(openedFinalPath, `\\`) || strings.HasPrefix(openedFinalPath, "//") {
			_ = root.Close()
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeInvalidPath, "Network UNC paths are not allowed for local vaults.", http.StatusBadRequest)
		}
		openedFinalPath = filepath.Clean(openedFinalPath)
		if !sameHostPath(openedFinalPath, canonical) {
			_ = root.Close()
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Opened vault root handle resolved to an unexpected path.", http.StatusForbidden)
		}
		if cfg.policyOpt != nil {
			if err := checkPolicyPath(openedFinalPath, *cfg.policyOpt); err != nil {
				_ = root.Close()
				return nil, "", rootDirIdentity{}, err
			}
		}
	}
	if cfg.expectedID.valid && openedID != cfg.expectedID {
		_ = root.Close()
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Mounted vault root identity changed.", http.StatusForbidden)
	}

	postInfo, postErr := os.Lstat(canonical)
	if postErr != nil || isMountEntryLinkOrReparse(canonical, postInfo) || !postInfo.IsDir() {
		_ = root.Close()
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Vault root changed after opening.", http.StatusForbidden)
	}
	if postID, ok := dirIdentityFromFileInfo(postInfo); ok && postID != openedID {
		_ = root.Close()
		return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Vault root changed after opening.", http.StatusForbidden)
	}
	if !cfg.allowRootSymlink {
		rawPostInfo, rawPostErr := os.Lstat(cleanRaw)
		if rawPostErr != nil || isMountEntryLinkOrReparse(cleanRaw, rawPostInfo) || !rawPostInfo.IsDir() {
			_ = root.Close()
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Vault root changed after opening.", http.StatusForbidden)
		}
		if rawPostID, ok := dirIdentityFromFileInfo(rawPostInfo); ok && rawPostID != openedID {
			_ = root.Close()
			return nil, "", rootDirIdentity{}, newVaultError(ErrCodeSymlinkEscape, "Vault root changed after opening.", http.StatusForbidden)
		}
	}

	return root, canonical, openedID, nil
}

func captureVerifiedRootIdentity(rootPath string, opt MountValidationOptions) (rootDirIdentity, error) {
	root, _, id, err := openVerifiedVaultRoot(rootPath, rootVerifyConfig{
		expectedCanonical: rootPath,
		policyOpt:         &opt,
	})
	if err != nil {
		return rootDirIdentity{}, err
	}
	_ = root.Close()
	return id, nil
}
