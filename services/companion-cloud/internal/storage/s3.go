package storage

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
)

const (
	defaultS3MaxBlobBytes int64 = 64 << 20
	s3ResponseDrainBytes  int64 = 4096
)

// S3BlobStore implements BlobStore against S3, Cloudflare R2, and MinIO
// endpoints using AWS Signature Version 4 over net/http.
type S3BlobStore struct {
	cfg    config.S3Config
	client *http.Client
	now    func() time.Time
}

// NewS3BlobStore validates S3/R2 configuration and constructs an S3BlobStore.
func NewS3BlobStore(cfg config.S3Config, client *http.Client) (*S3BlobStore, error) {
	if strings.TrimSpace(cfg.Endpoint) == "" {
		return nil, errors.New("s3 endpoint is required")
	}
	if strings.TrimSpace(cfg.Bucket) == "" {
		return nil, errors.New("s3 bucket is required")
	}
	if strings.TrimSpace(cfg.AccessKeyID) == "" || strings.TrimSpace(cfg.SecretAccessKey) == "" {
		return nil, errors.New("s3 credentials are required")
	}
	if strings.TrimSpace(cfg.Region) == "" {
		cfg.Region = "auto"
	}
	if cfg.MaxBlobBytes <= 0 {
		cfg.MaxBlobBytes = defaultS3MaxBlobBytes
	}
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}
	return &S3BlobStore{
		cfg:    cfg,
		client: client,
		now:    func() time.Time { return time.Now().UTC() },
	}, nil
}

func (s *S3BlobStore) objectURL(key string) (string, error) {
	clean, err := SanitizeObjectKey(key)
	if err != nil {
		return "", err
	}
	if prefix := strings.Trim(strings.TrimSpace(s.cfg.Prefix), "/"); prefix != "" {
		clean = prefix + "/" + clean
	}
	base, err := url.Parse(strings.TrimRight(s.cfg.Endpoint, "/"))
	if err != nil {
		return "", fmt.Errorf("parse s3 endpoint: %w", err)
	}
	segments := strings.Split(clean, "/")
	for i, seg := range segments {
		segments[i] = url.PathEscape(seg)
	}
	escapedKey := strings.Join(segments, "/")
	if s.cfg.ForcePathStyle {
		base.Path = strings.TrimRight(base.Path, "/") + "/" + url.PathEscape(s.cfg.Bucket) + "/" + escapedKey
	} else {
		base.Host = s.cfg.Bucket + "." + base.Host
		base.Path = strings.TrimRight(base.Path, "/") + "/" + escapedKey
	}
	return base.String(), nil
}

func (s *S3BlobStore) signedRequest(ctx context.Context, method, key string, body []byte) (*http.Request, error) {
	targetURL, err := s.objectURL(key)
	if err != nil {
		return nil, err
	}
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.ContentLength = int64(len(body))
		req.Header.Set("Content-Type", "application/octet-stream")
	}
	payloadHash := sha256Hex(body)
	ts := s.now().UTC()
	amzDate := ts.Format("20060102T150405Z")
	dateStamp := ts.Format("20060102")

	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)

	hostHeader := req.URL.Host
	canonicalHeaders := map[string]string{
		"host":                 hostHeader,
		"x-amz-content-sha256": payloadHash,
		"x-amz-date":           amzDate,
	}
	headerKeys := make([]string, 0, len(canonicalHeaders))
	for k := range canonicalHeaders {
		headerKeys = append(headerKeys, k)
	}
	sort.Strings(headerKeys)

	var canonHdrBuilder strings.Builder
	for _, k := range headerKeys {
		canonHdrBuilder.WriteString(k)
		canonHdrBuilder.WriteByte(':')
		canonHdrBuilder.WriteString(strings.TrimSpace(canonicalHeaders[k]))
		canonHdrBuilder.WriteByte('\n')
	}
	signedHeaders := strings.Join(headerKeys, ";")
	canonicalURI := req.URL.EscapedPath()
	if canonicalURI == "" {
		canonicalURI = "/"
	}

	canonicalRequest := strings.Join([]string{
		method,
		canonicalURI,
		req.URL.RawQuery,
		canonHdrBuilder.String(),
		signedHeaders,
		payloadHash,
	}, "\n")

	credentialScope := fmt.Sprintf("%s/%s/s3/aws4_request", dateStamp, s.cfg.Region)
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		credentialScope,
		sha256Hex([]byte(canonicalRequest)),
	}, "\n")

	signingKey := deriveAWS4SigningKey(s.cfg.SecretAccessKey, dateStamp, s.cfg.Region, "s3")
	signature := hex.EncodeToString(hmacSHA256(signingKey, []byte(stringToSign)))

	authHeader := fmt.Sprintf(
		"AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		s.cfg.AccessKeyID,
		credentialScope,
		signedHeaders,
		signature,
	)
	req.Header.Set("Authorization", authHeader)
	return req, nil
}

// Put uploads data under key.
func (s *S3BlobStore) Put(ctx context.Context, key string, data []byte) error {
	req, err := s.signedRequest(ctx, http.MethodPut, key, data)
	if err != nil {
		return err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("s3 put %s: %w", key, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("s3 put %s failed (%d): %s", key, resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, s3ResponseDrainBytes))
	return nil
}

// Get downloads the object payload for key.
func (s *S3BlobStore) Get(ctx context.Context, key string) ([]byte, error) {
	req, err := s.signedRequest(ctx, http.MethodGet, key, nil)
	if err != nil {
		return nil, err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("s3 get %s: %w", key, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, s3ResponseDrainBytes))
		return nil, ErrBlobNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return nil, fmt.Errorf("s3 get %s failed (%d): %s", key, resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	maxBytes := s.cfg.MaxBlobBytes
	if maxBytes <= 0 {
		maxBytes = defaultS3MaxBlobBytes
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("s3 get %s read body: %w", key, err)
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("s3 get %s: %w (%d bytes)", key, ErrBlobTooLarge, maxBytes)
	}
	return data, nil
}

// Stat returns object byte length using HTTP HEAD.
func (s *S3BlobStore) Stat(ctx context.Context, key string) (int64, error) {
	req, err := s.signedRequest(ctx, http.MethodHead, key, nil)
	if err != nil {
		return 0, err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return 0, fmt.Errorf("s3 head %s: %w", key, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, s3ResponseDrainBytes))
		return 0, ErrBlobNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, s3ResponseDrainBytes))
		return 0, fmt.Errorf("s3 head %s failed (%d)", key, resp.StatusCode)
	}
	if cl := resp.Header.Get("Content-Length"); cl != "" {
		if n, err := strconv.ParseInt(cl, 10, 64); err == nil {
			return n, nil
		}
	}
	return resp.ContentLength, nil
}

// Exists reports whether key exists in the bucket.
func (s *S3BlobStore) Exists(ctx context.Context, key string) (bool, error) {
	_, err := s.Stat(ctx, key)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, ErrBlobNotFound) {
		return false, nil
	}
	return false, err
}

// Delete deletes key from the bucket.
func (s *S3BlobStore) Delete(ctx context.Context, key string) error {
	req, err := s.signedRequest(ctx, http.MethodDelete, key, nil)
	if err != nil {
		return err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("s3 delete %s: %w", key, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, s3ResponseDrainBytes))
		return nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, s3ResponseDrainBytes))
		return fmt.Errorf("s3 delete %s failed (%d)", key, resp.StatusCode)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, s3ResponseDrainBytes))
	return nil
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

func deriveAWS4SigningKey(secret, dateStamp, region, service string) []byte {
	kDate := hmacSHA256([]byte("AWS4"+secret), []byte(dateStamp))
	kRegion := hmacSHA256(kDate, []byte(region))
	kService := hmacSHA256(kRegion, []byte(service))
	return hmacSHA256(kService, []byte("aws4_request"))
}
