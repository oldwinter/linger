package googleoauth

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type apiClient struct {
	manager  *Manager
	service  string
	baseURL  string
	maxBytes int64
}

func newAPIClient(manager *Manager, service, baseURL string, maxBytes int64) apiClient {
	if maxBytes <= 0 {
		maxBytes = defaultMaxJSONBytes
	}
	return apiClient{
		manager:  manager,
		service:  service,
		baseURL:  strings.TrimRight(baseURL, "/"),
		maxBytes: maxBytes,
	}
}

func (c apiClient) doJSON(ctx context.Context, method, relPath string, query url.Values, reqBody any, out any) error {
	var encoded []byte
	if reqBody != nil {
		var err error
		encoded, err = json.Marshal(reqBody)
		if err != nil {
			return fmt.Errorf("encode %s request body: %w", c.service, err)
		}
	}
	raw, err := c.doRaw(ctx, method, relPath, query, encoded, "application/json", c.maxBytes)
	if err != nil {
		return err
	}
	if out == nil || len(raw) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("decode %s API response: %w", c.service, err)
	}
	return nil
}

func (c apiClient) doRaw(ctx context.Context, method, relPath string, query url.Values, reqBody []byte, contentType string, maxBytes int64) ([]byte, error) {
	if c.manager == nil {
		return nil, ErrNotConfigured
	}
	if maxBytes <= 0 {
		maxBytes = c.maxBytes
	}
	targetURL := c.baseURL + relPath
	if len(query) > 0 {
		targetURL += "?" + query.Encode()
	}
	if err := validateEndpointURL(targetURL, c.manager.endpoints.allowLoopbackTest); err != nil {
		return nil, err
	}

	token, err := c.manager.AccessToken(ctx)
	if err != nil {
		return nil, err
	}
	var (
		data          []byte
		status        int
		retryAfter    time.Duration
		hasRetryAfter bool
		refreshedOnce bool
	)
	for attempt := 0; ; attempt++ {
		data, status, retryAfter, hasRetryAfter, err = c.sendOnceWithRetryMeta(ctx, method, targetURL, token, reqBody, contentType, maxBytes)
		if err != nil {
			return nil, err
		}
		if status == http.StatusUnauthorized && !refreshedOnce {
			refreshedOnce = true
			refreshed, refreshErr := c.manager.ForceRefresh(ctx, token)
			if refreshErr != nil {
				return nil, refreshErr
			}
			token = refreshed
			data, status, retryAfter, hasRetryAfter, err = c.sendOnceWithRetryMeta(ctx, method, targetURL, token, reqBody, contentType, maxBytes)
			if err != nil {
				return nil, err
			}
		}
		if isTransientRetryable(method, status) && attempt < maxTransientGetRetries {
			delay := transientRetryDelay(attempt, retryAfter, hasRetryAfter)
			if sleepErr := sleepWithContext(ctx, delay); sleepErr != nil {
				return nil, sleepErr
			}
			continue
		}
		break
	}
	if status < 200 || status >= 300 {
		return nil, parseGoogleAPIError(c.service, status, data)
	}
	return data, nil
}

func (c apiClient) sendOnce(ctx context.Context, method, targetURL, bearerToken string, reqBody []byte, contentType string, maxBytes int64) ([]byte, int, error) {
	data, status, _, _, err := c.sendOnceWithRetryMeta(ctx, method, targetURL, bearerToken, reqBody, contentType, maxBytes)
	return data, status, err
}

func (c apiClient) sendOnceWithRetryMeta(ctx context.Context, method, targetURL, bearerToken string, reqBody []byte, contentType string, maxBytes int64) ([]byte, int, time.Duration, bool, error) {
	var bodyReader io.Reader
	if len(reqBody) > 0 {
		bodyReader = bytes.NewReader(reqBody)
	}
	bearerToken = strings.TrimSpace(bearerToken)
	if bearerToken == "" || strings.ContainsAny(bearerToken, "\r\n\x00") {
		return nil, 0, 0, false, fmt.Errorf("%w: invalid bearer token", ErrNotConnected)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
	if err != nil {
		return nil, 0, 0, false, unwrapURLError(err)
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken)
	req.Header.Set("Accept", "application/json")
	if contentType != "" && len(reqBody) > 0 {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := c.manager.httpClient.Do(req)
	if err != nil {
		return nil, 0, 0, false, fmt.Errorf("request google %s API: %w", c.service, unwrapURLError(err))
	}
	defer resp.Body.Close()

	retryAfter, hasRetryAfter := parseRetryAfterHeader(resp.Header.Get("Retry-After"), c.manager.now())
	var (
		data []byte
	)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		data, err = readBoundedErrorBody(resp.Body)
	} else {
		data, err = readBoundedBody(resp.Body, maxBytes)
	}
	if err != nil {
		return nil, resp.StatusCode, retryAfter, hasRetryAfter, err
	}
	return data, resp.StatusCode, retryAfter, hasRetryAfter, nil
}

func validatePathSegment(name, value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" || len(trimmed) > 256 || strings.ContainsAny(trimmed, "/\\?%\r\n\x00") || hasASCIIControl(trimmed) || trimmed == "." || trimmed == ".." {
		return "", fmt.Errorf("%w: invalid %s", ErrInvalidInput, name)
	}
	return url.PathEscape(trimmed), nil
}
