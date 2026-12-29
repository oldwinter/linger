package transport

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"
)

const (
	maxGatewaySelectedDownloadFiles   = 64
	maxGatewaySelectedDownloadFileLen = 256
)

// validateGatewayLocalModelsSelectedFiles enforces the CapabilityLocalModelsExecute
// JSON schema rules for selected_files at decodeGatewayCommand before command
// dispatch:
//   - Omitted selected_files remains 100% valid for all actions.
//   - Any presence of selected_files on non-download actions (including [] or
//     null) is rejected.
//   - On action == "download", present selected_files must be a non-empty JSON
//     array (1..64) of unique, valid POSIX relative filenames with no traversal,
//     nulls, non-strings, or shell/URL metacharacters.
func validateGatewayLocalModelsSelectedFiles(encoded []byte) error {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &fields); err != nil {
		return fmt.Errorf("decode CapabilityLocalModelsExecute fields: %w", err)
	}
	rawSF, hasSF := fields["selected_files"]
	if !hasSF {
		return nil
	}
	var action string
	if rawAction, ok := fields["action"]; !ok || json.Unmarshal(rawAction, &action) != nil {
		return errors.New("CapabilityLocalModelsExecute requires string action")
	}
	if action != "download" {
		return fmt.Errorf("CapabilityLocalModelsExecute selected_files is only allowed for action download (got %q)", action)
	}
	trimmed := bytes.TrimSpace(rawSF)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return errors.New("CapabilityLocalModelsExecute selected_files must be a non-empty JSON array of strings")
	}
	var rawItems []json.RawMessage
	if err := json.Unmarshal(trimmed, &rawItems); err != nil {
		return fmt.Errorf("decode CapabilityLocalModelsExecute selected_files: %w", err)
	}
	if len(rawItems) == 0 {
		return errors.New("CapabilityLocalModelsExecute selected_files must contain at least 1 filename when present")
	}
	if len(rawItems) > maxGatewaySelectedDownloadFiles {
		return fmt.Errorf("CapabilityLocalModelsExecute selected_files exceeds maximum of %d items", maxGatewaySelectedDownloadFiles)
	}
	seen := make(map[string]struct{}, len(rawItems))
	for _, rawItem := range rawItems {
		itemBytes := bytes.TrimSpace(rawItem)
		if len(itemBytes) < 2 || itemBytes[0] != '"' {
			return errors.New("CapabilityLocalModelsExecute selected_files entries must be strings")
		}
		var item string
		if err := json.Unmarshal(itemBytes, &item); err != nil {
			return fmt.Errorf("decode CapabilityLocalModelsExecute selected_files entry: %w", err)
		}
		if err := validateGatewaySelectedDownloadPath(item); err != nil {
			return err
		}
		if _, dup := seen[item]; dup {
			return fmt.Errorf("CapabilityLocalModelsExecute selected_files contains duplicate entry %q", item)
		}
		seen[item] = struct{}{}
	}
	return nil
}

func validateGatewaySelectedDownloadPath(raw string) error {
	if raw == "" || raw != strings.TrimSpace(raw) {
		return errors.New("CapabilityLocalModelsExecute selected_files contains empty or whitespace-padded filename")
	}
	if len(raw) > maxGatewaySelectedDownloadFileLen {
		return fmt.Errorf("CapabilityLocalModelsExecute selected_files entry exceeds %d bytes", maxGatewaySelectedDownloadFileLen)
	}
	if strings.HasPrefix(raw, "/") || strings.HasSuffix(raw, "/") || strings.HasPrefix(raw, "-") {
		return errors.New("CapabilityLocalModelsExecute selected_files entry must be a clean relative filename")
	}
	if strings.Contains(raw, "\\") || strings.Contains(raw, "//") || strings.Contains(raw, ":") {
		return errors.New("CapabilityLocalModelsExecute selected_files entry contains disallowed path separator")
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c < 0x20 || c >= 0x7f {
			return errors.New("CapabilityLocalModelsExecute selected_files entry contains control or non-ASCII byte")
		}
		switch c {
		case '?', '#', '*', '[', ']', '~', '$', '`', '"', '\'', ';', '|', '&', '<', '>':
			return errors.New("CapabilityLocalModelsExecute selected_files entry contains disallowed character")
		}
	}
	for _, seg := range strings.Split(raw, "/") {
		if seg == "" || seg == "." || seg == ".." || strings.Contains(seg, "..") {
			return errors.New("CapabilityLocalModelsExecute selected_files entry contains path traversal")
		}
	}
	cleaned := path.Clean(raw)
	if cleaned != raw || cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return errors.New("CapabilityLocalModelsExecute selected_files entry must be canonical relative path")
	}
	return nil
}
