package agentconnectedapps

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	stdimage "image"
	"image/draw"
	"image/jpeg"
	_ "image/png" // decode PNG inline images
	"mime"
	"mime/multipart"
	"net/mail"
	"net/textproto"
	"path"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
)

// Gmail web drops base64 images inside HTML, so images travel as inline
// parts of a multipart/related message referenced from the HTML by cid.
const MaxInlineImageBytes = 5 << 20

// MaxMailAttachmentBytes bounds a draft's file attachments in total. The draft
// travels as one raw message through the provider proxy, well under Gmail's
// 25 MB message limit once base64 encoded.
const MaxMailAttachmentBytes = 15 << 20

var (
	// ErrMailRecipients reports a recipient that is not a plain email address.
	ErrMailRecipients = fmt.Errorf("%w: recipients", ErrInvalid)
	// ErrMailTooLarge reports images or attachments over their size limit.
	ErrMailTooLarge = fmt.Errorf("%w: too large", ErrInvalid)
)

type InlineImage struct {
	ContentID, Filename, MediaType string
	Bytes                          []byte
}

// MailAttachment is a file the email carries as an attachment.
type MailAttachment struct {
	Filename, MediaType string
	Bytes               []byte
}

type GmailDraftMessage struct {
	To, Cc      []string
	Subject     string
	HTML        string
	Images      []InlineImage
	Attachments []MailAttachment
}

type gmailDraftProvider interface {
	SaveGmailDraft(ctx context.Context, connectedAccountID, draftID, raw string) (composio.GmailDraft, error)
}

type preparedPart struct {
	contentType        string
	contentDisposition string
	contentID          string
	bytes              []byte
}

func containsASCIIControl(value string) bool {
	for i := 0; i < len(value); i++ {
		if value[i] < 0x20 || value[i] == 0x7f {
			return true
		}
	}
	return false
}

// formatPartMediaType parses, validates, and re-formats a MIME part's media
// type with the part's filename as the name parameter, failing closed if
// formatting produces an empty or header-breaking value.
func formatPartMediaType(raw, name string, requireImage bool) (string, error) {
	if containsASCIIControl(raw) || containsASCIIControl(name) || strings.TrimSpace(name) == "" {
		return "", ErrInvalid
	}
	mediaType, params, err := mime.ParseMediaType(raw)
	if err != nil {
		return "", ErrInvalid
	}
	major, sub, ok := strings.Cut(mediaType, "/")
	if !ok || major == "" || sub == "" {
		return "", ErrInvalid
	}
	if requireImage && major != "image" {
		return "", ErrInvalid
	}
	merged := make(map[string]string, len(params)+1)
	for key, value := range params {
		if containsASCIIControl(key) || containsASCIIControl(value) {
			return "", ErrInvalid
		}
		merged[key] = value
	}
	merged["name"] = name
	formatted := mime.FormatMediaType(mediaType, merged)
	if formatted == "" || containsASCIIControl(formatted) {
		return "", ErrInvalid
	}
	return formatted, nil
}

func formatPartDisposition(disposition, filename string) (string, error) {
	if containsASCIIControl(disposition) || containsASCIIControl(filename) || strings.TrimSpace(filename) == "" {
		return "", ErrInvalid
	}
	formatted := mime.FormatMediaType(disposition, map[string]string{"filename": filename})
	if formatted == "" || containsASCIIControl(formatted) {
		return "", ErrInvalid
	}
	return formatted, nil
}

// BuildGmailDraftRaw returns the message in Gmail's raw form (base64url).
func BuildGmailDraftRaw(message GmailDraftMessage) (string, error) {
	addresses := func(values []string) (string, error) {
		parsed := make([]string, 0, len(values))
		for _, value := range values {
			if containsASCIIControl(value) {
				return "", ErrInvalid
			}
			address, err := mail.ParseAddress(strings.TrimSpace(value))
			if err != nil || containsASCIIControl(address.Address) || containsASCIIControl(address.Name) {
				return "", ErrInvalid
			}
			parsed = append(parsed, address.String())
		}
		return strings.Join(parsed, ", "), nil
	}
	// A draft may have no recipients yet; Gmail requires them only to send.
	to, err := addresses(message.To)
	if err != nil {
		return "", ErrMailRecipients
	}
	cc, err := addresses(message.Cc)
	if err != nil {
		return "", ErrMailRecipients
	}
	subject := strings.TrimSpace(message.Subject)
	if subject == "" || containsASCIIControl(message.Subject) || strings.TrimSpace(message.HTML) == "" {
		return "", ErrInvalid
	}
	images := make([]preparedPart, 0, len(message.Images))
	total := 0
	for _, image := range message.Images {
		total += len(image.Bytes)
		if image.ContentID == "" || strings.ContainsAny(image.ContentID, "<> \"") ||
			containsASCIIControl(image.ContentID) || containsASCIIControl(image.Filename) {
			return "", ErrInvalid
		}
		filename := image.Filename
		if strings.TrimSpace(filename) == "" {
			filename = image.ContentID
		}
		contentType, err := formatPartMediaType(image.MediaType, filename, true)
		if err != nil {
			return "", err
		}
		disposition, err := formatPartDisposition("inline", filename)
		if err != nil {
			return "", err
		}
		images = append(images, preparedPart{
			contentType:        contentType,
			contentDisposition: disposition,
			contentID:          "<" + image.ContentID + ">",
			bytes:              image.Bytes,
		})
	}
	if total > MaxInlineImageBytes {
		return "", ErrMailTooLarge
	}
	attachments := make([]preparedPart, 0, len(message.Attachments))
	attached := 0
	for _, attachment := range message.Attachments {
		attached += len(attachment.Bytes)
		if strings.TrimSpace(attachment.Filename) == "" || containsASCIIControl(attachment.Filename) {
			return "", ErrInvalid
		}
		contentType, err := formatPartMediaType(attachment.MediaType, attachment.Filename, false)
		if err != nil {
			return "", err
		}
		disposition, err := formatPartDisposition("attachment", attachment.Filename)
		if err != nil {
			return "", err
		}
		attachments = append(attachments, preparedPart{
			contentType:        contentType,
			contentDisposition: disposition,
			bytes:              attachment.Bytes,
		})
	}
	if attached > MaxMailAttachmentBytes {
		return "", ErrMailTooLarge
	}
	// The body and its inline images are one multipart/related part.
	var related bytes.Buffer
	parts := multipart.NewWriter(&related)
	html, err := parts.CreatePart(textproto.MIMEHeader{
		"Content-Type":              {"text/html; charset=UTF-8"},
		"Content-Transfer-Encoding": {"base64"},
	})
	if err != nil {
		return "", err
	}
	if err := writeBase64Lines(html, []byte(message.HTML)); err != nil {
		return "", err
	}
	for _, image := range images {
		part, err := parts.CreatePart(textproto.MIMEHeader{
			"Content-Type":              {image.contentType},
			"Content-Transfer-Encoding": {"base64"},
			"Content-ID":                {image.contentID},
			"Content-Disposition":       {image.contentDisposition},
		})
		if err != nil {
			return "", err
		}
		if err := writeBase64Lines(part, image.bytes); err != nil {
			return "", err
		}
	}
	if err := parts.Close(); err != nil {
		return "", err
	}
	relatedType := fmt.Sprintf("multipart/related; type=\"text/html\"; boundary=%q", parts.Boundary())
	var header bytes.Buffer
	if to != "" {
		fmt.Fprintf(&header, "To: %s\r\n", to)
	}
	if cc != "" {
		fmt.Fprintf(&header, "Cc: %s\r\n", cc)
	}
	fmt.Fprintf(&header, "Subject: %s\r\nMIME-Version: 1.0\r\n", mime.BEncoding.Encode("UTF-8", subject))
	if len(attachments) == 0 {
		fmt.Fprintf(&header, "Content-Type: %s\r\n\r\n", relatedType)
		return base64.URLEncoding.EncodeToString(append(header.Bytes(), related.Bytes()...)), nil
	}
	// Attachments sit beside the body in multipart/mixed.
	var body bytes.Buffer
	mixed := multipart.NewWriter(&body)
	fmt.Fprintf(&header, "Content-Type: multipart/mixed; boundary=%q\r\n\r\n", mixed.Boundary())
	part, err := mixed.CreatePart(textproto.MIMEHeader{"Content-Type": {relatedType}})
	if err != nil {
		return "", err
	}
	if _, err := part.Write(related.Bytes()); err != nil {
		return "", err
	}
	for _, attachment := range attachments {
		part, err := mixed.CreatePart(textproto.MIMEHeader{
			"Content-Type":              {attachment.contentType},
			"Content-Transfer-Encoding": {"base64"},
			"Content-Disposition":       {attachment.contentDisposition},
		})
		if err != nil {
			return "", err
		}
		if err := writeBase64Lines(part, attachment.bytes); err != nil {
			return "", err
		}
	}
	if err := mixed.Close(); err != nil {
		return "", err
	}
	return base64.URLEncoding.EncodeToString(append(header.Bytes(), body.Bytes()...)), nil
}

func writeBase64Lines(writer interface{ Write([]byte) (int, error) }, content []byte) error {
	encoded := base64.StdEncoding.EncodeToString(content)
	for len(encoded) > 76 {
		if _, err := writer.Write([]byte(encoded[:76] + "\r\n")); err != nil {
			return err
		}
		encoded = encoded[76:]
	}
	_, err := writer.Write([]byte(encoded + "\r\n"))
	return err
}

// SaveGmailDraft saves raw as a draft on a Gmail connection the Agent may use,
// under the same grant and connection checks as tool execution. It never sends.
func (s *Service) SaveGmailDraft(ctx context.Context, token, connectionID, draftID, raw string) (draft composio.GmailDraft, err error) {
	if s == nil {
		return composio.GmailDraft{}, unavailableError(nil)
	}
	provider, ok := s.provider.(gmailDraftProvider)
	if !ok {
		return composio.GmailDraft{}, unavailableError(nil)
	}
	if raw == "" {
		return composio.GmailDraft{}, ErrInvalid
	}
	return s.saveProviderCanvasDraft(ctx, token, connectionID, MailCanvasGmail, draftID, func(ctx context.Context, upstreamID, draftID string) (composio.GmailDraft, error) {
		return provider.SaveGmailDraft(ctx, upstreamID, draftID, raw)
	})
}

type outlookDraftProvider interface {
	SaveOutlookDraft(context.Context, string, string, composio.OutlookDraftMessage) (composio.GmailDraft, error)
}

func (s *Service) saveOutlookDraft(ctx context.Context, token, connectionID, draftID string, message *composio.OutlookDraftMessage) (composio.GmailDraft, error) {
	provider, ok := s.provider.(outlookDraftProvider)
	if !ok || message == nil {
		return composio.GmailDraft{}, unavailableError(nil)
	}
	return s.saveProviderCanvasDraft(ctx, token, connectionID, MailCanvasOutlook, draftID, func(ctx context.Context, upstreamID, draftID string) (composio.GmailDraft, error) {
		return provider.SaveOutlookDraft(ctx, upstreamID, draftID, *message)
	})
}

func canDirectlySaveMailDraft(connection externalsource.AgentToolConnection, attribution ExternalAttribution) error {
	if attribution.ExternalNonOwner {
		return fmt.Errorf("%w: saving mail drafts directly is not permitted for externally triggered non-owner requests", agentauth.ErrForbidden)
	}
	if connection.WritePolicy == externalsource.WritePolicyAlwaysAsk {
		return fmt.Errorf("%w: this mail connection requires explicit confirmation before saving drafts", agentauth.ErrForbidden)
	}
	return nil
}

type draftAuthorizationFn func(context.Context) (externalsource.AgentToolConnection, ExternalAttribution, string, error)

func (s *Service) saveProviderCanvasDraft(ctx context.Context, token, connectionID, target, draftID string, save func(context.Context, string, string) (composio.GmailDraft, error)) (draft composio.GmailDraft, err error) {
	connectionID = strings.TrimSpace(connectionID)
	if !connectionIDPattern.MatchString(connectionID) || len(draftID) > 256 {
		return composio.GmailDraft{}, ErrInvalid
	}
	if s == nil || s.pool == nil || s.contexts == nil || s.connections == nil {
		return composio.GmailDraft{}, unavailableError(nil)
	}
	return s.saveProviderCanvasDraftWithAuth(ctx, target, draftID, func(callCtx context.Context) (externalsource.AgentToolConnection, ExternalAttribution, string, error) {
		return s.authorizeExecutionWithDetails(callCtx, token, connectionID)
	}, save)
}

func (s *Service) saveProviderCanvasDraftWithAuth(
	ctx context.Context,
	target, draftID string,
	authorize draftAuthorizationFn,
	save func(context.Context, string, string) (composio.GmailDraft, error),
) (draft composio.GmailDraft, err error) {
	if s == nil || authorize == nil || save == nil {
		return composio.GmailDraft{}, unavailableError(nil)
	}
	connection, attribution, tenantID, err := authorize(ctx)
	if err != nil {
		return composio.GmailDraft{}, err
	}
	if connection.AppKey != target || connection.ToolkitSlug != target {
		return composio.GmailDraft{}, ErrInvalid
	}
	if err = canDirectlySaveMailDraft(connection, attribution); err != nil {
		return composio.GmailDraft{}, err
	}
	ctx = withRouteWritePolicy(withRouteTenantID(ctx, tenantID), connection.WritePolicy)
	var providerError string
	defer func() {
		s.logCall(ctx, "mail/canvas-draft", connection, "", "", callOutcome(err), "provider_error", providerError)
	}()
	guardTarget := outboundguard.ConnectorTarget(connection.AppKey, outboundguard.OperationWrite)
	var guardCheck outboundguard.CheckResult
	guardSettled := false
	defer func() {
		if !guardSettled && s.outboundGuard != nil && guardTarget != "" && guardCheck.HalfOpenProbe {
			s.outboundGuard.ReleaseProbe(tenantID, guardTarget, guardCheck.Epoch)
		}
	}()
	if s.outboundGuard != nil && guardTarget != "" {
		guardCheck = s.outboundGuard.CheckAndConsume(tenantID, guardTarget)
		if !guardCheck.Allowed {
			err = outboundCircuitOpenError(guardCheck)
			return composio.GmailDraft{}, err
		}
	}
	if err = s.checkConnectionActive(ctx, connection); err != nil {
		if s.recordConnectorPreFlightFailure(tenantID, guardTarget, guardCheck, err) {
			guardSettled = true
		}
		return composio.GmailDraft{}, err
	}
	current, currentAttr, _, err := authorize(ctx)
	if err != nil {
		return composio.GmailDraft{}, err
	}
	if current != connection {
		err = mapToolError(externalsource.ErrNotActive, "execute")
		return composio.GmailDraft{}, err
	}
	if err = canDirectlySaveMailDraft(current, currentAttr); err != nil {
		return composio.GmailDraft{}, err
	}
	draft, err = save(ctx, connection.UpstreamConnectionID, draftID)
	if s.outboundGuard != nil && guardTarget != "" {
		s.recordConnectorOutboundStatus(tenantID, guardTarget, guardCheck, composio.ToolExecution{Successful: err == nil}, err)
		guardSettled = true
	}
	if err != nil {
		providerError = sanitizedErrorClass(err)
		return composio.GmailDraft{}, attachSearchDiagnostics(uncertainExecutionError(err), "save_mail_canvas_draft", 1, 1)
	}
	return draft, nil
}

// MailCanvasTargetOf returns the mail canvas target of a connection the Agent
// may use: the canvas its draft is built from must name that mail app. It also
// enforces WritePolicyAlwaysAsk and non-Owner external attribution before any
// canvas export or draft lease begins.
func (s *Service) MailCanvasTargetOf(ctx context.Context, token, connectionID string) (string, error) {
	target, _, err := s.mailCanvasTargetWithTenant(ctx, token, connectionID)
	return target, err
}

func (s *Service) mailCanvasTargetWithTenant(ctx context.Context, token, connectionID string) (string, string, error) {
	if !connectionIDPattern.MatchString(strings.TrimSpace(connectionID)) {
		return "", "", ErrInvalid
	}
	if s == nil || s.pool == nil || s.contexts == nil || s.connections == nil {
		return "", "", unavailableError(nil)
	}
	connection, attribution, tenantID, err := s.authorizeExecutionWithDetails(ctx, token, strings.TrimSpace(connectionID))
	if err != nil {
		return "", "", err
	}
	if !IsMailCanvasTarget(connection.AppKey) {
		return "", "", ErrInvalid
	}
	if err := canDirectlySaveMailDraft(connection, attribution); err != nil {
		return "", "", err
	}
	return connection.AppKey, tenantID, nil
}

// saveFeishuDraft saves a whole message as a draft on a Feishu Mail
// connection the Agent may use, under the same checks as SaveGmailDraft.
func (s *Service) saveFeishuDraft(ctx context.Context, token, connectionID, draftID string, raw []byte) (draft composio.GmailDraft, err error) {
	connectionID = strings.TrimSpace(connectionID)
	if !connectionIDPattern.MatchString(connectionID) || len(raw) == 0 || len(draftID) > 256 {
		return composio.GmailDraft{}, ErrInvalid
	}
	if s == nil || s.pool == nil || s.contexts == nil || s.connections == nil {
		return composio.GmailDraft{}, unavailableError(nil)
	}
	saver, ok := s.provider.(nativeDraftSaver)
	if !ok {
		return composio.GmailDraft{}, unavailableError(nil)
	}
	return s.saveFeishuDraftWithAuth(ctx, draftID, raw, func(callCtx context.Context) (externalsource.AgentToolConnection, ExternalAttribution, string, error) {
		return s.authorizeExecutionWithDetails(callCtx, token, connectionID)
	}, saver)
}

func (s *Service) saveFeishuDraftWithAuth(
	ctx context.Context,
	draftID string,
	raw []byte,
	authorize draftAuthorizationFn,
	saver nativeDraftSaver,
) (draft composio.GmailDraft, err error) {
	if len(raw) == 0 || len(draftID) > 256 {
		return composio.GmailDraft{}, ErrInvalid
	}
	if s == nil || authorize == nil || saver == nil {
		return composio.GmailDraft{}, unavailableError(nil)
	}
	connection, attribution, tenantID, err := authorize(ctx)
	if err != nil {
		return composio.GmailDraft{}, err
	}
	if connection.AppKey != MailCanvasFeishu {
		return composio.GmailDraft{}, ErrInvalid
	}
	if err = canDirectlySaveMailDraft(connection, attribution); err != nil {
		return composio.GmailDraft{}, err
	}
	ctx = withRouteWritePolicy(withRouteTenantID(ctx, tenantID), connection.WritePolicy)
	defer func() {
		s.logCall(ctx, "mail/canvas-draft", connection, "", "", callOutcome(err))
	}()
	guardTarget := outboundguard.ConnectorTarget(connection.AppKey, outboundguard.OperationWrite)
	var guardCheck outboundguard.CheckResult
	guardSettled := false
	defer func() {
		if !guardSettled && s.outboundGuard != nil && guardTarget != "" && guardCheck.HalfOpenProbe {
			s.outboundGuard.ReleaseProbe(tenantID, guardTarget, guardCheck.Epoch)
		}
	}()
	if s.outboundGuard != nil && guardTarget != "" {
		guardCheck = s.outboundGuard.CheckAndConsume(tenantID, guardTarget)
		if !guardCheck.Allowed {
			err = outboundCircuitOpenError(guardCheck)
			return composio.GmailDraft{}, err
		}
	}
	if err = s.checkConnectionActive(ctx, connection); err != nil {
		if s.recordConnectorPreFlightFailure(tenantID, guardTarget, guardCheck, err) {
			guardSettled = true
		}
		return composio.GmailDraft{}, err
	}
	current, currentAttr, _, err := authorize(ctx)
	if err != nil {
		return composio.GmailDraft{}, err
	}
	if current != connection {
		err = mapToolError(externalsource.ErrNotActive, "execute")
		return composio.GmailDraft{}, err
	}
	if err = canDirectlySaveMailDraft(current, currentAttr); err != nil {
		return composio.GmailDraft{}, err
	}
	saved, err := saver.SaveDraftRaw(ctx, connection.UpstreamConnectionID, draftID, raw)
	if s.outboundGuard != nil && guardTarget != "" {
		s.recordConnectorOutboundStatus(tenantID, guardTarget, guardCheck, composio.ToolExecution{Successful: err == nil}, err)
		guardSettled = true
	}
	if errors.Is(err, externalsource.ErrNotActive) {
		return composio.GmailDraft{}, mapToolError(err, "execute")
	}
	if err != nil {
		return composio.GmailDraft{}, uncertainExecutionError(err)
	}
	return composio.GmailDraft{DraftID: saved}, nil
}

// AgentPrincipal returns who is calling, for reading the canvas they draft from.
func (s *Service) AgentPrincipal(ctx context.Context, token string) (agentauth.Authorization, error) {
	if s == nil || s.contexts == nil {
		return agentauth.Authorization{}, unavailableError(nil)
	}
	return s.contexts.Authorize(ctx, token, "execute_app_tool")
}

// compactImageThreshold is where an inline image is re-encoded: model-generated
// PNGs of 2-3 MB make the draft too large for the provider proxy to accept in time.
const compactImageThreshold = 512 << 10

// CompactInlineImage re-encodes a large PNG or JPEG as a JPEG for the email,
// flattening transparency onto white. Other images, and images the re-encoding
// would not shrink, are returned unchanged.
func CompactInlineImage(image InlineImage) InlineImage {
	if len(image.Bytes) <= compactImageThreshold ||
		(image.MediaType != "image/png" && image.MediaType != "image/jpeg") {
		return image
	}
	source, _, err := stdimage.Decode(bytes.NewReader(image.Bytes))
	if err != nil {
		return image
	}
	flat := stdimage.NewRGBA(source.Bounds())
	draw.Draw(flat, flat.Bounds(), stdimage.White, stdimage.Point{}, draw.Src)
	draw.Draw(flat, flat.Bounds(), source, source.Bounds().Min, draw.Over)
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, flat, &jpeg.Options{Quality: 85}); err != nil || encoded.Len() >= len(image.Bytes) {
		return image
	}
	image.Bytes, image.MediaType = encoded.Bytes(), "image/jpeg"
	if image.Filename != "" {
		image.Filename = strings.TrimSuffix(image.Filename, path.Ext(image.Filename)) + ".jpg"
	}
	return image
}

// NewInlineContentID returns a Content-ID unique to one message.
func NewInlineContentID(assetID string) string {
	suffix := make([]byte, 4)
	_, _ = rand.Read(suffix)
	return assetID + "." + hex.EncodeToString(suffix) + "@linger"
}
