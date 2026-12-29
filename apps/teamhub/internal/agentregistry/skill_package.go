package agentregistry

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"time"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
)

func (s *Service) storeSkillPackageFiles(ctx context.Context, pkg skill.Package) ([]storedSkillPackageFile, error) {
	stored := make([]storedSkillPackageFile, 0, len(pkg.Files))
	for _, file := range pkg.Files {
		object, err := s.artifacts.Put(ctx, bytes.NewReader(file.Content))
		if err != nil {
			s.deleteSkillPackageObjects(ctx, stored)
			return nil, err
		}
		stored = append(stored, storedSkillPackageFile{File: file, Object: object})
	}
	return stored, nil
}

func (s *Service) storeStagedSkillPackageFiles(ctx context.Context, tenantID, decisionID string, pkg skill.Package) ([]storedSkillPackageFile, error) {
	stored := make([]storedSkillPackageFile, 0, len(pkg.Files))
	usedKeys := make(map[string]struct{}, len(pkg.Files))
	for _, file := range pkg.Files {
		var key string
		for range 8 {
			candidate, err := artifactstore.NewDecisionBoundStagedSkillKey(tenantID, decisionID)
			if err != nil {
				s.rollbackStagedSkillPackageObjects(ctx, stored)
				return nil, err
			}
			if _, dup := usedKeys[candidate]; !dup {
				key = candidate
				usedKeys[candidate] = struct{}{}
				break
			}
		}
		if key == "" {
			s.rollbackStagedSkillPackageObjects(ctx, stored)
			return nil, artifactstore.ErrObjectConflict
		}
		size := int64(len(file.Content))
		digest := sha256.Sum256(file.Content)
		object, _, err := s.artifacts.PutIfAbsent(ctx, key, bytes.NewReader(file.Content), size, digest)
		if err != nil {
			s.rollbackStagedSkillPackageObjects(ctx, stored)
			return nil, err
		}
		stored = append(stored, storedSkillPackageFile{File: file, Object: object})
	}
	return stored, nil
}

func (s *Service) rollbackStagedSkillPackageObjects(ctx context.Context, files []storedSkillPackageFile) {
	if s == nil || s.artifacts == nil || len(files) == 0 {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	// Share ONE request-detached deadline across all rolled-back staged files
	// so short HTTP deadlines cannot truncate cleanup and slow stores cannot
	// multiply the timeout per file.
	rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.effectiveStagedCleanupTimeout())
	defer cancel()
	for _, file := range files {
		if rollbackCtx.Err() != nil {
			if s.logger != nil {
				s.logger.Error("stop staged Skill rollback after shared deadline expired", "object_key", file.Object.Key, "error", rollbackCtx.Err())
			}
			break
		}
		if err := s.artifacts.Delete(rollbackCtx, file.Object.Key); err != nil {
			if errors.Is(err, artifactstore.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
				continue
			}
			if s.logger != nil {
				s.logger.Error("remove uncommitted staged Skill Package object", "object_key", file.Object.Key, "error", err)
			}
			if rollbackCtx.Err() != nil {
				break
			}
		}
	}
}

func (s *Service) deleteSkillPackageObjects(ctx context.Context, files []storedSkillPackageFile) {
	for _, file := range files {
		if err := artifactstore.DeleteDetached(ctx, s.artifacts, file.Object.Key); err != nil {
			if s.logger != nil {
				s.logger.Error("remove uncommitted Skill Package object", "object_key", file.Object.Key, "error", err)
			}
		}
	}
}

func (s *Service) readSkillPackageObject(ctx context.Context, objectKey string, size int64, expectedHash []byte) ([]byte, error) {
	if s == nil || s.artifacts == nil {
		return nil, errors.New("artifact object store is required")
	}
	// Database metadata defines the immutable content; reads verify the length and hash again and reject corrupted or replaced storage objects.
	object, err := s.artifacts.Open(ctx, objectKey)
	if err != nil {
		return nil, err
	}
	content, readErr := io.ReadAll(io.LimitReader(object, size+1))
	closeErr := object.Close()
	if readErr != nil || closeErr != nil {
		return nil, errors.Join(readErr, closeErr)
	}
	digest := sha256.Sum256(content)
	if int64(len(content)) != size || !bytes.Equal(digest[:], expectedHash) {
		return nil, fmt.Errorf("%w: stored Skill Package file failed its immutable metadata check", artifactstore.ErrContentMismatch)
	}
	return content, nil
}

func writeSkillPackageZIP(destination io.Writer, packageName string, files []skill.PackageFile) error {
	// Fixed order, timestamps, permissions, and compression keep the download bytes of the same immutable Package stable.
	ordered := append([]skill.PackageFile(nil), files...)
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].Path < ordered[j].Path })
	writer := zip.NewWriter(destination)
	fixedTime := time.Date(1980, time.January, 1, 0, 0, 0, 0, time.UTC)
	for _, file := range ordered {
		header := &zip.FileHeader{Name: packageName + "/" + file.Path, Method: zip.Store, Modified: fixedTime}
		header.SetMode(0o644)
		entry, err := writer.CreateHeader(header)
		if err != nil {
			_ = writer.Close()
			return err
		}
		if _, err = entry.Write(file.Content); err != nil {
			_ = writer.Close()
			return err
		}
	}
	return writer.Close()
}
