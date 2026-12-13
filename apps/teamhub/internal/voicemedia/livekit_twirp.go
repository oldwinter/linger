package voicemedia

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

const (
	twirpCodeCanceled           = "canceled"
	twirpCodeUnknown            = "unknown"
	twirpCodeInvalidArgument    = "invalid_argument"
	twirpCodeMalformed          = "malformed"
	twirpCodeDeadlineExceeded   = "deadline_exceeded"
	twirpCodeNotFound           = "not_found"
	twirpCodeBadRoute           = "bad_route"
	twirpCodeAlreadyExists      = "already_exists"
	twirpCodePermissionDenied   = "permission_denied"
	twirpCodeUnauthenticated    = "unauthenticated"
	twirpCodeResourceExhausted  = "resource_exhausted"
	twirpCodeFailedPrecondition = "failed_precondition"
	twirpCodeAborted            = "aborted"
	twirpCodeOutOfRange         = "out_of_range"
	twirpCodeUnimplemented      = "unimplemented"
	twirpCodeInternal           = "internal"
	twirpCodeUnavailable        = "unavailable"
	twirpCodeDataLoss           = "data_loss"

	liveKitTwirpTimeoutHeader = "X-Twirp-Timeout-Ms"
	liveKitErrorDetailsKey    = "error_details"
	liveKitMaxResponseBytes   = 4 << 20
	liveKitDefaultHTTPTimeout = 30 * time.Second
)

type liveKitTwirpError struct {
	Code       string
	Msg        string
	Meta       map[string]string
	HTTPStatus int
}

func (e *liveKitTwirpError) Error() string {
	return fmt.Sprintf("twirp error %s: %s", e.Code, e.Msg)
}

func newLiveKitTwirpError(code, msg string) *liveKitTwirpError {
	return &liveKitTwirpError{Code: code, Msg: msg}
}

type liveKitTwirpClient struct {
	baseURL    string
	apiKey     string
	apiSecret  string
	httpClient *http.Client
	now        func() time.Time
}

func cloneDefaultHTTPTransport() http.RoundTripper {
	if base, ok := http.DefaultTransport.(*http.Transport); ok {
		return base.Clone()
	}
	return http.DefaultTransport
}

func disallowLiveKitRedirects(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

func hardenLiveKitHTTPClient(in *http.Client) *http.Client {
	if in == nil {
		return &http.Client{
			Transport:     http.DefaultTransport,
			Timeout:       liveKitDefaultHTTPTimeout,
			CheckRedirect: disallowLiveKitRedirects,
		}
	}
	out := *in
	out.CheckRedirect = disallowLiveKitRedirects
	if out.Timeout <= 0 {
		out.Timeout = liveKitDefaultHTTPTimeout
	}
	return &out
}

func newLiveKitTwirpClient(apiURL, apiKey, apiSecret string) *liveKitTwirpClient {
	return &liveKitTwirpClient{
		baseURL:   strings.TrimRight(liveKitToHTTPURL(apiURL), "/"),
		apiKey:    apiKey,
		apiSecret: apiSecret,
		httpClient: hardenLiveKitHTTPClient(&http.Client{
			Transport: cloneDefaultHTTPTransport(),
		}),
		now: time.Now,
	}
}

func liveKitToHTTPURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return trimmed
	}
	switch strings.ToLower(parsed.Scheme) {
	case "ws":
		parsed.Scheme = "http"
		return parsed.String()
	case "wss":
		parsed.Scheme = "https"
		return parsed.String()
	case "http":
		parsed.Scheme = "http"
		return parsed.String()
	case "https":
		parsed.Scheme = "https"
		return parsed.String()
	default:
		return trimmed
	}
}

func isAcceptedLiveKitSuccessContentType(rawHeader string, emptyBody bool) bool {
	mediaType, _, err := mime.ParseMediaType(rawHeader)
	if err != nil {
		return false
	}
	switch mediaType {
	case "application/json", "application/twirp+json":
		return true
	case "application/protobuf":
		// Accept empty Twirp protobuf responses (zero-byte Empty messages) for
		// compatibility with legacy protobuf test stubs while rejecting non-empty
		// binary or non-JSON responses.
		return emptyBody
	default:
		return false
	}
}

func (c *liveKitTwirpClient) doRPC(ctx context.Context, path string, grant liveKitVideoGrant, reqBody, respBody any) error {
	now := c.now
	if now == nil {
		now = time.Now
	}
	token, err := signLiveKitJWT(c.apiKey, c.apiSecret, now(), liveKitDefaultTokenTTL, liveKitTokenClaims{
		Video: &grant,
	})
	if err != nil {
		return err
	}
	encoded, err := json.Marshal(reqBody)
	if err != nil {
		return fmt.Errorf("marshal LiveKit request: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, bytes.NewReader(encoded))
	if err != nil {
		return fmt.Errorf("build LiveKit request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	if deadline, ok := ctx.Deadline(); ok {
		if remaining := time.Until(deadline); remaining > 0 {
			req.Header.Set(liveKitTwirpTimeoutHeader, strconv.FormatInt(remaining.Milliseconds(), 10))
		}
	}
	resp, err := hardenLiveKitHTTPClient(c.httpClient).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	body, readErr := io.ReadAll(io.LimitReader(resp.Body, liveKitMaxResponseBytes+1))
	if readErr != nil {
		return fmt.Errorf("read LiveKit response: %w", readErr)
	}
	if len(body) > liveKitMaxResponseBytes {
		return newLiveKitTwirpError(twirpCodeInternal, "LiveKit response exceeded size limit")
	}
	if resp.StatusCode != http.StatusOK {
		return parseLiveKitTwirpError(resp.StatusCode, resp.Header.Get("Content-Type"), body)
	}
	trimmed := bytes.TrimSpace(body)
	contentType := resp.Header.Get("Content-Type")
	if !isAcceptedLiveKitSuccessContentType(contentType, len(trimmed) == 0) {
		return &liveKitTwirpError{
			Code:       twirpCodeInternal,
			Msg:        fmt.Sprintf("unexpected Content-Type %q from LiveKit", contentType),
			HTTPStatus: resp.StatusCode,
		}
	}
	if len(trimmed) == 0 {
		return nil
	}
	if respBody == nil {
		if !json.Valid(trimmed) {
			return &liveKitTwirpError{
				Code:       twirpCodeInternal,
				Msg:        "decode LiveKit response: invalid JSON payload",
				HTTPStatus: resp.StatusCode,
			}
		}
		return nil
	}
	if err := json.Unmarshal(trimmed, respBody); err != nil {
		return fmt.Errorf("decode LiveKit response: %w", err)
	}
	return nil
}

func parseLiveKitTwirpError(httpStatus int, contentType string, body []byte) error {
	if httpStatus >= http.StatusMultipleChoices && httpStatus < http.StatusBadRequest {
		return &liveKitTwirpError{
			Code:       twirpCodeInternal,
			Msg:        fmt.Sprintf("unexpected HTTP %d redirect from LiveKit", httpStatus),
			HTTPStatus: httpStatus,
		}
	}
	mediaType, _, _ := mime.ParseMediaType(contentType)
	trimmed := bytes.TrimSpace(body)
	if mediaType == "application/json" || mediaType == "application/twirp+json" || (len(trimmed) > 0 && trimmed[0] == '{') {
		var envelope struct {
			Code string            `json:"code"`
			Msg  string            `json:"msg"`
			Meta map[string]string `json:"meta"`
		}
		if err := json.Unmarshal(trimmed, &envelope); err == nil && isValidTwirpErrorCode(envelope.Code) {
			code := envelope.Code
			if details := envelope.Meta[liveKitErrorDetailsKey]; details != "" {
				if grpcCode, ok := decodeGRPCStatusCodeFromDetails(details); ok {
					code = grpcCode
				}
			}
			return &liveKitTwirpError{
				Code:       code,
				Msg:        envelope.Msg,
				Meta:       envelope.Meta,
				HTTPStatus: httpStatus,
			}
		}
	}
	code := twirpCodeFromHTTPStatus(httpStatus)
	msg := fmt.Sprintf("HTTP %d from LiveKit", httpStatus)
	if len(trimmed) > 0 {
		snippet := string(trimmed)
		if len(snippet) > 256 {
			snippet = snippet[:256]
		}
		msg = fmt.Sprintf("HTTP %d from LiveKit: %s", httpStatus, snippet)
	}
	return &liveKitTwirpError{
		Code:       code,
		Msg:        msg,
		HTTPStatus: httpStatus,
	}
}

func isValidTwirpErrorCode(code string) bool {
	switch code {
	case twirpCodeCanceled,
		twirpCodeUnknown,
		twirpCodeInvalidArgument,
		twirpCodeMalformed,
		twirpCodeDeadlineExceeded,
		twirpCodeNotFound,
		twirpCodeBadRoute,
		twirpCodeAlreadyExists,
		twirpCodePermissionDenied,
		twirpCodeUnauthenticated,
		twirpCodeResourceExhausted,
		twirpCodeFailedPrecondition,
		twirpCodeAborted,
		twirpCodeOutOfRange,
		twirpCodeUnimplemented,
		twirpCodeInternal,
		twirpCodeUnavailable,
		twirpCodeDataLoss:
		return true
	default:
		return false
	}
}

// twirpCodeFromHTTPStatus maps non-JSON HTTP error responses according to the
// Twirp v8 specification for intermediary errors. Notably, a non-JSON 404 is
// bad_route rather than not_found so a misconfigured URL is not mistaken for an
// absent Room.
func twirpCodeFromHTTPStatus(status int) string {
	if status >= http.StatusMultipleChoices && status < http.StatusBadRequest {
		return twirpCodeInternal
	}
	switch status {
	case http.StatusBadRequest:
		return twirpCodeInternal
	case http.StatusUnauthorized:
		return twirpCodeUnauthenticated
	case http.StatusForbidden:
		return twirpCodePermissionDenied
	case http.StatusNotFound:
		return twirpCodeBadRoute
	case http.StatusRequestTimeout:
		return twirpCodeDeadlineExceeded
	case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return twirpCodeUnavailable
	default:
		return twirpCodeUnknown
	}
}

func decodeBase64Flexible(encoded string) ([]byte, error) {
	trimmed := strings.TrimSpace(encoded)
	if trimmed == "" {
		return nil, errors.New("empty base64 payload")
	}
	if strings.Contains(trimmed, "=") {
		return base64.StdEncoding.DecodeString(trimmed)
	}
	return base64.RawStdEncoding.DecodeString(trimmed)
}

// decodeGRPCStatusCodeFromDetails extracts field 1 (code) from a base64-encoded
// protobuf google.rpc.Status carried in LiveKit's Twirp error_details metadata.
func decodeGRPCStatusCodeFromDetails(encoded string) (string, bool) {
	raw, err := decodeBase64Flexible(encoded)
	if err != nil {
		return "", false
	}
	pos := 0
	for pos < len(raw) {
		tag, n := binary.Uvarint(raw[pos:])
		if n <= 0 {
			return "", false
		}
		pos += n
		fieldNum := tag >> 3
		wireType := tag & 0x7
		switch wireType {
		case 0: // varint
			val, m := binary.Uvarint(raw[pos:])
			if m <= 0 {
				return "", false
			}
			pos += m
			if fieldNum == 1 {
				return twirpCodeFromGRPCStatus(val)
			}
		case 1: // 64-bit
			if pos+8 > len(raw) {
				return "", false
			}
			pos += 8
		case 2: // length-delimited
			length, m := binary.Uvarint(raw[pos:])
			if m <= 0 {
				return "", false
			}
			pos += m
			if length > uint64(len(raw)-pos) {
				return "", false
			}
			pos += int(length)
		case 5: // 32-bit
			if pos+4 > len(raw) {
				return "", false
			}
			pos += 4
		default:
			return "", false
		}
	}
	return "", false
}

func twirpCodeFromGRPCStatus(code uint64) (string, bool) {
	switch code {
	case 1:
		return twirpCodeCanceled, true
	case 2:
		return twirpCodeUnknown, true
	case 3:
		return twirpCodeInvalidArgument, true
	case 4:
		return twirpCodeDeadlineExceeded, true
	case 5:
		return twirpCodeNotFound, true
	case 6:
		return twirpCodeAlreadyExists, true
	case 7:
		return twirpCodePermissionDenied, true
	case 8:
		return twirpCodeResourceExhausted, true
	case 9:
		return twirpCodeFailedPrecondition, true
	case 10:
		return twirpCodeAborted, true
	case 11:
		return twirpCodeOutOfRange, true
	case 12:
		return twirpCodeUnimplemented, true
	case 13:
		return twirpCodeInternal, true
	case 14:
		return twirpCodeUnavailable, true
	case 15:
		return twirpCodeDataLoss, true
	case 16:
		return twirpCodeUnauthenticated, true
	default:
		return "", false
	}
}

// --- LiveKit RoomService & AgentDispatchService wire types ---

type liveKitInt64 int64

func (n *liveKitInt64) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*n = 0
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		if s == "" {
			*n = 0
			return nil
		}
		parsed, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			return err
		}
		*n = liveKitInt64(parsed)
		return nil
	}
	var parsed int64
	if err := json.Unmarshal(trimmed, &parsed); err != nil {
		return err
	}
	*n = liveKitInt64(parsed)
	return nil
}

func unmarshalLiveKitEnum(data []byte, byName map[string]int32) (int32, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0, nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return 0, err
		}
		if val, ok := byName[s]; ok {
			return val, nil
		}
		if parsed, err := strconv.ParseInt(s, 10, 32); err == nil {
			return int32(parsed), nil
		}
		return 0, nil
	}
	var num int32
	if err := json.Unmarshal(trimmed, &num); err != nil {
		return 0, err
	}
	return num, nil
}

type liveKitParticipantState int32

const (
	liveKitParticipantStateJoining      liveKitParticipantState = 0
	liveKitParticipantStateJoined       liveKitParticipantState = 1
	liveKitParticipantStateActive       liveKitParticipantState = 2
	liveKitParticipantStateDisconnected liveKitParticipantState = 3
)

var liveKitParticipantStateByName = map[string]int32{
	"JOINING":      0,
	"JOINED":       1,
	"ACTIVE":       2,
	"DISCONNECTED": 3,
}

func (s liveKitParticipantState) MarshalJSON() ([]byte, error) {
	for name, val := range liveKitParticipantStateByName {
		if liveKitParticipantState(val) == s {
			return json.Marshal(name)
		}
	}
	return json.Marshal(int32(s))
}

func (s *liveKitParticipantState) UnmarshalJSON(data []byte) error {
	val, err := unmarshalLiveKitEnum(data, liveKitParticipantStateByName)
	if err != nil {
		return err
	}
	*s = liveKitParticipantState(val)
	return nil
}

type liveKitParticipantKind int32

const (
	liveKitParticipantKindStandard  liveKitParticipantKind = 0
	liveKitParticipantKindIngress   liveKitParticipantKind = 1
	liveKitParticipantKindEgress    liveKitParticipantKind = 2
	liveKitParticipantKindSIP       liveKitParticipantKind = 3
	liveKitParticipantKindAgent     liveKitParticipantKind = 4
	liveKitParticipantKindConnector liveKitParticipantKind = 7
	liveKitParticipantKindBridge    liveKitParticipantKind = 8
)

var liveKitParticipantKindByName = map[string]int32{
	"STANDARD":  0,
	"INGRESS":   1,
	"EGRESS":    2,
	"SIP":       3,
	"AGENT":     4,
	"CONNECTOR": 7,
	"BRIDGE":    8,
}

func (k liveKitParticipantKind) MarshalJSON() ([]byte, error) {
	for name, val := range liveKitParticipantKindByName {
		if liveKitParticipantKind(val) == k {
			return json.Marshal(name)
		}
	}
	return json.Marshal(int32(k))
}

func (k *liveKitParticipantKind) UnmarshalJSON(data []byte) error {
	val, err := unmarshalLiveKitEnum(data, liveKitParticipantKindByName)
	if err != nil {
		return err
	}
	*k = liveKitParticipantKind(val)
	return nil
}

type liveKitTrackSource int32

const (
	liveKitTrackSourceUnknown          liveKitTrackSource = 0
	liveKitTrackSourceCamera           liveKitTrackSource = 1
	liveKitTrackSourceMicrophone       liveKitTrackSource = 2
	liveKitTrackSourceScreenShare      liveKitTrackSource = 3
	liveKitTrackSourceScreenShareAudio liveKitTrackSource = 4
)

var liveKitTrackSourceByName = map[string]int32{
	"UNKNOWN":            0,
	"CAMERA":             1,
	"MICROPHONE":         2,
	"SCREEN_SHARE":       3,
	"SCREEN_SHARE_AUDIO": 4,
}

func (s liveKitTrackSource) MarshalJSON() ([]byte, error) {
	for name, val := range liveKitTrackSourceByName {
		if liveKitTrackSource(val) == s {
			return json.Marshal(name)
		}
	}
	return json.Marshal(int32(s))
}

func (s *liveKitTrackSource) UnmarshalJSON(data []byte) error {
	val, err := unmarshalLiveKitEnum(data, liveKitTrackSourceByName)
	if err != nil {
		return err
	}
	*s = liveKitTrackSource(val)
	return nil
}

type liveKitDataPacketKind int32

const (
	liveKitDataPacketReliable liveKitDataPacketKind = 0
	liveKitDataPacketLossy    liveKitDataPacketKind = 1
)

func (k liveKitDataPacketKind) MarshalJSON() ([]byte, error) {
	switch k {
	case liveKitDataPacketReliable:
		return []byte(`"RELIABLE"`), nil
	case liveKitDataPacketLossy:
		return []byte(`"LOSSY"`), nil
	default:
		return json.Marshal(int32(k))
	}
}

func (k *liveKitDataPacketKind) UnmarshalJSON(data []byte) error {
	val, err := unmarshalLiveKitEnum(data, map[string]int32{
		"RELIABLE": 0,
		"LOSSY":    1,
	})
	if err != nil {
		return err
	}
	*k = liveKitDataPacketKind(val)
	return nil
}

type liveKitJobStatus int32

const (
	liveKitJobStatusPending liveKitJobStatus = 0
	liveKitJobStatusRunning liveKitJobStatus = 1
	liveKitJobStatusSuccess liveKitJobStatus = 2
	liveKitJobStatusFailed  liveKitJobStatus = 3
)

var liveKitJobStatusByName = map[string]int32{
	"JS_PENDING": 0,
	"JS_RUNNING": 1,
	"JS_SUCCESS": 2,
	"JS_FAILED":  3,
}

func (s liveKitJobStatus) String() string {
	switch s {
	case liveKitJobStatusPending:
		return "JS_PENDING"
	case liveKitJobStatusRunning:
		return "JS_RUNNING"
	case liveKitJobStatusSuccess:
		return "JS_SUCCESS"
	case liveKitJobStatusFailed:
		return "JS_FAILED"
	default:
		return strconv.Itoa(int(s))
	}
}

func (s liveKitJobStatus) MarshalJSON() ([]byte, error) {
	return json.Marshal(s.String())
}

func (s *liveKitJobStatus) UnmarshalJSON(data []byte) error {
	val, err := unmarshalLiveKitEnum(data, liveKitJobStatusByName)
	if err != nil {
		return err
	}
	*s = liveKitJobStatus(val)
	return nil
}

type liveKitCreateRoomRequest struct {
	Name             string `json:"name,omitempty"`
	EmptyTimeout     uint32 `json:"empty_timeout,omitempty"`
	DepartureTimeout uint32 `json:"departure_timeout,omitempty"`
	MaxParticipants  uint32 `json:"max_participants,omitempty"`
}

type liveKitRoom struct {
	Sid      string `json:"sid,omitempty"`
	Name     string `json:"name,omitempty"`
	Metadata string `json:"metadata,omitempty"`
}

type liveKitListRoomsRequest struct {
	Names []string `json:"names,omitempty"`
}

type liveKitListRoomsResponse struct {
	Rooms []*liveKitRoom `json:"rooms,omitempty"`
}

type liveKitDeleteRoomRequest struct {
	Room string `json:"room,omitempty"`
}

type liveKitListParticipantsRequest struct {
	Room string `json:"room,omitempty"`
}

type liveKitTrackInfo struct {
	Sid    string             `json:"sid,omitempty"`
	Source liveKitTrackSource `json:"source,omitempty"`
}

type liveKitParticipantInfo struct {
	Sid        string                  `json:"sid,omitempty"`
	Identity   string                  `json:"identity,omitempty"`
	State      liveKitParticipantState `json:"state,omitempty"`
	Kind       liveKitParticipantKind  `json:"kind,omitempty"`
	Attributes map[string]string       `json:"attributes,omitempty"`
	Tracks     []*liveKitTrackInfo     `json:"tracks,omitempty"`
}

type liveKitListParticipantsResponse struct {
	Participants []*liveKitParticipantInfo `json:"participants,omitempty"`
}

type liveKitRemoveParticipantRequest struct {
	Room     string `json:"room,omitempty"`
	Identity string `json:"identity,omitempty"`
}

type liveKitUpdateRoomMetadataRequest struct {
	Room     string `json:"room,omitempty"`
	Metadata string `json:"metadata,omitempty"`
}

type liveKitSendDataRequest struct {
	Room  string                `json:"room,omitempty"`
	Data  []byte                `json:"data,omitempty"`
	Kind  liveKitDataPacketKind `json:"kind"`
	Topic *string               `json:"topic,omitempty"`
	Nonce []byte                `json:"nonce,omitempty"`
}

type liveKitCreateAgentDispatchRequest struct {
	AgentName string `json:"agent_name,omitempty"`
	Room      string `json:"room,omitempty"`
	Metadata  string `json:"metadata,omitempty"`
}

type liveKitDeleteAgentDispatchRequest struct {
	DispatchID string `json:"dispatch_id,omitempty"`
	Room       string `json:"room,omitempty"`
}

type liveKitListAgentDispatchRequest struct {
	DispatchID string `json:"dispatch_id,omitempty"`
	Room       string `json:"room,omitempty"`
}

type liveKitJobState struct {
	Status              liveKitJobStatus `json:"status,omitempty"`
	StartedAt           int64            `json:"started_at,omitempty,string"`
	ParticipantIdentity string           `json:"participant_identity,omitempty"`
}

func (s *liveKitJobState) UnmarshalJSON(data []byte) error {
	var raw struct {
		Status                   liveKitJobStatus `json:"status"`
		StartedAtSnake           liveKitInt64     `json:"started_at"`
		StartedAtCamel           liveKitInt64     `json:"startedAt"`
		ParticipantIdentitySnake string           `json:"participant_identity"`
		ParticipantIdentityCamel string           `json:"participantIdentity"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	s.Status = raw.Status
	if raw.StartedAtSnake != 0 {
		s.StartedAt = int64(raw.StartedAtSnake)
	} else {
		s.StartedAt = int64(raw.StartedAtCamel)
	}
	if raw.ParticipantIdentitySnake != "" {
		s.ParticipantIdentity = raw.ParticipantIdentitySnake
	} else {
		s.ParticipantIdentity = raw.ParticipantIdentityCamel
	}
	return nil
}

type liveKitJob struct {
	ID    string           `json:"id,omitempty"`
	State *liveKitJobState `json:"state,omitempty"`
}

type liveKitAgentDispatchState struct {
	Jobs      []*liveKitJob `json:"jobs,omitempty"`
	CreatedAt int64         `json:"created_at,omitempty,string"`
}

func (s *liveKitAgentDispatchState) UnmarshalJSON(data []byte) error {
	var raw struct {
		Jobs           []*liveKitJob `json:"jobs"`
		CreatedAtSnake liveKitInt64  `json:"created_at"`
		CreatedAtCamel liveKitInt64  `json:"createdAt"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	s.Jobs = raw.Jobs
	if raw.CreatedAtSnake != 0 {
		s.CreatedAt = int64(raw.CreatedAtSnake)
	} else {
		s.CreatedAt = int64(raw.CreatedAtCamel)
	}
	return nil
}

type liveKitAgentDispatch struct {
	ID        string                     `json:"id,omitempty"`
	AgentName string                     `json:"agent_name,omitempty"`
	Room      string                     `json:"room,omitempty"`
	Metadata  string                     `json:"metadata,omitempty"`
	State     *liveKitAgentDispatchState `json:"state,omitempty"`
}

func (d *liveKitAgentDispatch) UnmarshalJSON(data []byte) error {
	var raw struct {
		ID             string                     `json:"id"`
		AgentNameSnake string                     `json:"agent_name"`
		AgentNameCamel string                     `json:"agentName"`
		Room           string                     `json:"room"`
		Metadata       string                     `json:"metadata"`
		State          *liveKitAgentDispatchState `json:"state"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	d.ID = raw.ID
	if raw.AgentNameSnake != "" {
		d.AgentName = raw.AgentNameSnake
	} else {
		d.AgentName = raw.AgentNameCamel
	}
	d.Room = raw.Room
	d.Metadata = raw.Metadata
	d.State = raw.State
	return nil
}

type liveKitListAgentDispatchResponse struct {
	AgentDispatches []*liveKitAgentDispatch `json:"agent_dispatches,omitempty"`
}

func (r *liveKitListAgentDispatchResponse) UnmarshalJSON(data []byte) error {
	var raw struct {
		Snake []*liveKitAgentDispatch `json:"agent_dispatches"`
		Camel []*liveKitAgentDispatch `json:"agentDispatches"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	if len(raw.Snake) > 0 {
		r.AgentDispatches = raw.Snake
	} else {
		r.AgentDispatches = raw.Camel
	}
	return nil
}

// --- RPC methods ---

func (c *liveKitTwirpClient) CreateRoom(ctx context.Context, req *liveKitCreateRoomRequest) (*liveKitRoom, error) {
	var resp liveKitRoom
	if err := c.doRPC(ctx, "/twirp/livekit.RoomService/CreateRoom", liveKitVideoGrant{RoomCreate: true}, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *liveKitTwirpClient) ListRooms(ctx context.Context, req *liveKitListRoomsRequest) (*liveKitListRoomsResponse, error) {
	var resp liveKitListRoomsResponse
	if err := c.doRPC(ctx, "/twirp/livekit.RoomService/ListRooms", liveKitVideoGrant{RoomList: true}, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *liveKitTwirpClient) DeleteRoom(ctx context.Context, req *liveKitDeleteRoomRequest) error {
	return c.doRPC(ctx, "/twirp/livekit.RoomService/DeleteRoom", liveKitVideoGrant{RoomCreate: true}, req, nil)
}

func (c *liveKitTwirpClient) ListParticipants(ctx context.Context, req *liveKitListParticipantsRequest) (*liveKitListParticipantsResponse, error) {
	var resp liveKitListParticipantsResponse
	if err := c.doRPC(ctx, "/twirp/livekit.RoomService/ListParticipants", liveKitVideoGrant{RoomAdmin: true, Room: req.Room}, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *liveKitTwirpClient) RemoveParticipant(ctx context.Context, req *liveKitRemoveParticipantRequest) error {
	return c.doRPC(ctx, "/twirp/livekit.RoomService/RemoveParticipant", liveKitVideoGrant{RoomAdmin: true, Room: req.Room}, req, nil)
}

func (c *liveKitTwirpClient) UpdateRoomMetadata(ctx context.Context, req *liveKitUpdateRoomMetadataRequest) (*liveKitRoom, error) {
	var resp liveKitRoom
	if err := c.doRPC(ctx, "/twirp/livekit.RoomService/UpdateRoomMetadata", liveKitVideoGrant{RoomAdmin: true, Room: req.Room}, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *liveKitTwirpClient) SendData(ctx context.Context, req *liveKitSendDataRequest) error {
	copyReq := *req
	if len(copyReq.Nonce) == 0 {
		if nonce, err := uuid.New().MarshalBinary(); err == nil {
			copyReq.Nonce = nonce
		}
	}
	return c.doRPC(ctx, "/twirp/livekit.RoomService/SendData", liveKitVideoGrant{RoomAdmin: true, Room: copyReq.Room}, &copyReq, nil)
}

func (c *liveKitTwirpClient) CreateDispatch(ctx context.Context, req *liveKitCreateAgentDispatchRequest) (*liveKitAgentDispatch, error) {
	var resp liveKitAgentDispatch
	if err := c.doRPC(ctx, "/twirp/livekit.AgentDispatchService/CreateDispatch", liveKitVideoGrant{RoomAdmin: true, Room: req.Room}, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *liveKitTwirpClient) DeleteDispatch(ctx context.Context, req *liveKitDeleteAgentDispatchRequest) (*liveKitAgentDispatch, error) {
	var resp liveKitAgentDispatch
	if err := c.doRPC(ctx, "/twirp/livekit.AgentDispatchService/DeleteDispatch", liveKitVideoGrant{RoomAdmin: true, Room: req.Room}, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func (c *liveKitTwirpClient) ListDispatch(ctx context.Context, req *liveKitListAgentDispatchRequest) (*liveKitListAgentDispatchResponse, error) {
	var resp liveKitListAgentDispatchResponse
	if err := c.doRPC(ctx, "/twirp/livekit.AgentDispatchService/ListDispatch", liveKitVideoGrant{RoomAdmin: true, Room: req.Room}, req, &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}

func isLiveKitNotFound(err error) bool {
	if err == nil {
		return false
	}
	var twirpErr *liveKitTwirpError
	if errors.As(err, &twirpErr) {
		return twirpErr.Code == twirpCodeNotFound
	}
	return false
}
