package feishu

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net/mail"
	"net/textproto"
	"strings"
	"time"
)

// Attachment is one file part of a message.
type Attachment struct {
	Name        string
	ContentType string
	ContentID   string
	Inline      bool
	Data        []byte
}

// Message is an email as TeamHub builds or edits it. Feishu's draft API takes
// whole RFC 5322 messages, so drafts are built here and an update rewrites the
// draft from its parsed parts.
type Message struct {
	To, Cc, Bcc []string
	Subject     string
	Text        string
	HTML        string
	InReplyTo   string
	References  []string
	Attachments []Attachment
}

// ErrMalformedMessage reports a draft whose MIME structure TeamHub cannot
// rebuild without losing parts.
var ErrMalformedMessage = errors.New("the Feishu draft is not a message TeamHub can rebuild")

// ErrInvalidHeader reports an RFC 5322 or MIME header value containing
// forbidden control characters (CR, LF, or NUL) or invalid address syntax.
var ErrInvalidHeader = errors.New("the Feishu message header is invalid")

func containsHeaderControl(value string) bool {
	return strings.ContainsAny(value, "\r\n\x00")
}

func hasUnfoldedLineBreak(value string) bool {
	if strings.ContainsRune(value, '\x00') {
		return true
	}
	for i := 0; i < len(value); i++ {
		switch value[i] {
		case '\r':
			if i+2 >= len(value) || value[i+1] != '\n' || (value[i+2] != ' ' && value[i+2] != '\t') {
				return true
			}
			i++
		case '\n':
			return true
		}
	}
	return false
}

// BuildMessage encodes msg as an RFC 5322 message: text and HTML bodies as
// alternatives, and attachments, inline ones included, as parts beside them.
func BuildMessage(msg Message) ([]byte, error) {
	if containsHeaderControl(msg.Subject) {
		return nil, fmt.Errorf("%w: subject contains forbidden control characters", ErrInvalidHeader)
	}
	if containsHeaderControl(msg.InReplyTo) {
		return nil, fmt.Errorf("%w: In-Reply-To contains forbidden control characters", ErrInvalidHeader)
	}
	for _, ref := range msg.References {
		if containsHeaderControl(ref) {
			return nil, fmt.Errorf("%w: References contains forbidden control characters", ErrInvalidHeader)
		}
	}
	toHeader, err := addressList(msg.To)
	if err != nil {
		return nil, err
	}
	ccHeader, err := addressList(msg.Cc)
	if err != nil {
		return nil, err
	}
	bccHeader, err := addressList(msg.Bcc)
	if err != nil {
		return nil, err
	}

	var out bytes.Buffer
	writeHeader := func(name, value string, allowFolded bool) error {
		if value == "" {
			return nil
		}
		if containsHeaderControl(name) {
			return fmt.Errorf("%w: header name contains forbidden control characters", ErrInvalidHeader)
		}
		if allowFolded {
			if hasUnfoldedLineBreak(value) {
				return fmt.Errorf("%w: header %s contains unfolded line break", ErrInvalidHeader, name)
			}
		} else if containsHeaderControl(value) {
			return fmt.Errorf("%w: header %s contains forbidden control characters", ErrInvalidHeader, name)
		}
		fmt.Fprintf(&out, "%s: %s\r\n", name, value)
		return nil
	}
	for _, h := range []struct {
		name        string
		value       string
		allowFolded bool
	}{
		{"Date", time.Now().UTC().Format(time.RFC1123Z), false},
		{"Message-ID", newMessageID(), false},
		{"To", toHeader, false},
		{"Cc", ccHeader, false},
		{"Bcc", bccHeader, false},
		{"Subject", mime.QEncoding.Encode("utf-8", msg.Subject), true},
		{"In-Reply-To", strings.TrimSpace(msg.InReplyTo), false},
		{"References", strings.Join(msg.References, " "), false},
		{"MIME-Version", "1.0", false},
	} {
		if err := writeHeader(h.name, h.value, h.allowFolded); err != nil {
			return nil, err
		}
	}
	body, bodyHeader, err := bodyPart(msg)
	if err != nil {
		return nil, err
	}
	if len(msg.Attachments) == 0 {
		for _, name := range []string{"Content-Type", "Content-Transfer-Encoding"} {
			if err := writeHeader(name, bodyHeader.Get(name), false); err != nil {
				return nil, err
			}
		}
		out.WriteString("\r\n")
		out.Write(body)
		return out.Bytes(), nil
	}
	writer := multipart.NewWriter(&out)
	if err := writeHeader("Content-Type", "multipart/mixed; boundary="+writer.Boundary(), false); err != nil {
		return nil, err
	}
	out.WriteString("\r\n")
	part, err := writer.CreatePart(bodyHeader)
	if err != nil {
		return nil, err
	}
	if _, err = part.Write(body); err != nil {
		return nil, err
	}
	for _, attachment := range msg.Attachments {
		if err = writeAttachment(writer, attachment); err != nil {
			return nil, err
		}
	}
	if err = writer.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// bodyPart returns the encoded body and its part header: one text part, or
// text and HTML as multipart/alternative.
func bodyPart(msg Message) ([]byte, textproto.MIMEHeader, error) {
	if msg.HTML == "" {
		return quotedPrintable(msg.Text), textproto.MIMEHeader{
			"Content-Type":              {`text/plain; charset="utf-8"`},
			"Content-Transfer-Encoding": {"quoted-printable"},
		}, nil
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, alternative := range []struct{ kind, text string }{{"text/plain", msg.Text}, {"text/html", msg.HTML}} {
		if alternative.text == "" {
			continue
		}
		part, err := writer.CreatePart(textproto.MIMEHeader{
			"Content-Type":              {alternative.kind + `; charset="utf-8"`},
			"Content-Transfer-Encoding": {"quoted-printable"},
		})
		if err != nil {
			return nil, nil, err
		}
		if _, err = part.Write(quotedPrintable(alternative.text)); err != nil {
			return nil, nil, err
		}
	}
	if err := writer.Close(); err != nil {
		return nil, nil, err
	}
	return body.Bytes(), textproto.MIMEHeader{"Content-Type": {"multipart/alternative; boundary=" + writer.Boundary()}}, nil
}

func writeAttachment(writer *multipart.Writer, attachment Attachment) error {
	if containsHeaderControl(attachment.Name) {
		return fmt.Errorf("%w: attachment filename contains forbidden control characters", ErrInvalidHeader)
	}
	if containsHeaderControl(attachment.ContentID) {
		return fmt.Errorf("%w: attachment Content-ID contains forbidden control characters", ErrInvalidHeader)
	}
	disposition := "attachment"
	if attachment.Inline {
		disposition = "inline"
	}
	formattedCT := formatAttachmentContentType(attachment.ContentType, attachment.Name)
	if formattedCT == "" || containsHeaderControl(formattedCT) {
		return fmt.Errorf("%w: invalid attachment Content-Type", ErrInvalidHeader)
	}
	formattedCD := mime.FormatMediaType(disposition, map[string]string{"filename": attachment.Name})
	if formattedCD == "" || containsHeaderControl(formattedCD) {
		return fmt.Errorf("%w: invalid attachment Content-Disposition", ErrInvalidHeader)
	}
	header := textproto.MIMEHeader{
		"Content-Type":              {formattedCT},
		"Content-Disposition":       {formattedCD},
		"Content-Transfer-Encoding": {"base64"},
	}
	if attachment.ContentID != "" {
		cid := strings.Trim(strings.TrimSpace(attachment.ContentID), "<>")
		if cid == "" || containsHeaderControl(cid) {
			return fmt.Errorf("%w: invalid attachment Content-ID", ErrInvalidHeader)
		}
		header.Set("Content-ID", "<"+cid+">")
	}
	for k, vals := range header {
		if containsHeaderControl(k) {
			return fmt.Errorf("%w: invalid MIME header key", ErrInvalidHeader)
		}
		for _, v := range vals {
			if containsHeaderControl(v) {
				return fmt.Errorf("%w: MIME header %s contains forbidden control characters", ErrInvalidHeader, k)
			}
		}
	}
	part, err := writer.CreatePart(header)
	if err != nil {
		return err
	}
	encoded := base64.StdEncoding.EncodeToString(attachment.Data)
	for len(encoded) > 76 {
		if _, err = io.WriteString(part, encoded[:76]+"\r\n"); err != nil {
			return err
		}
		encoded = encoded[76:]
	}
	_, err = io.WriteString(part, encoded+"\r\n")
	return err
}

// formatAttachmentContentType ensures an attachment part carries a valid leaf
// media type: mime.ParseMediaType also accepts subtype-less Content-Disposition
// tokens, and multipart/* parts cannot be base64-encoded leaf attachments.
func formatAttachmentContentType(raw, name string) string {
	mediaType, params, err := mime.ParseMediaType(raw)
	if err != nil || !strings.Contains(mediaType, "/") || strings.HasPrefix(mediaType, "multipart/") {
		mediaType = "application/octet-stream"
		params = map[string]string{}
	}
	if name != "" {
		params["name"] = name
	} else {
		delete(params, "name")
	}
	if formatted := mime.FormatMediaType(mediaType, params); formatted != "" {
		return formatted
	}
	if name != "" {
		if formatted := mime.FormatMediaType("application/octet-stream", map[string]string{"name": name}); formatted != "" {
			return formatted
		}
	}
	return "application/octet-stream"
}

// ParseMessage reads the parts TeamHub builds back from a message: addresses,
// subject, threading headers, text and HTML bodies, and file parts.
func ParseMessage(raw []byte) (Message, error) {
	parsed, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		return Message{}, errors.Join(ErrMalformedMessage, err)
	}
	decoder := new(mime.WordDecoder)
	subject, err := decoder.DecodeHeader(parsed.Header.Get("Subject"))
	if err != nil {
		subject = parsed.Header.Get("Subject")
	}
	msg := Message{
		To: headerAddresses(parsed.Header, "To"), Cc: headerAddresses(parsed.Header, "Cc"), Bcc: headerAddresses(parsed.Header, "Bcc"),
		Subject: subject, InReplyTo: strings.TrimSpace(parsed.Header.Get("In-Reply-To")),
		References: strings.Fields(parsed.Header.Get("References")),
	}
	if err = readPart(&msg, textproto.MIMEHeader(parsed.Header), parsed.Body, 0); err != nil {
		return Message{}, err
	}
	return msg, nil
}

func readPart(msg *Message, header textproto.MIMEHeader, body io.Reader, depth int) error {
	if depth > 8 {
		return ErrMalformedMessage
	}
	mediaType, params, err := mime.ParseMediaType(header.Get("Content-Type"))
	if err != nil {
		mediaType, params = "text/plain", map[string]string{}
	}
	if strings.HasPrefix(mediaType, "multipart/") {
		reader := multipart.NewReader(body, params["boundary"])
		for {
			part, err := reader.NextRawPart()
			if errors.Is(err, io.EOF) {
				return nil
			}
			if err != nil {
				return errors.Join(ErrMalformedMessage, err)
			}
			if err = readPart(msg, part.Header, part, depth+1); err != nil {
				return err
			}
		}
	}
	content, err := decodeTransfer(header.Get("Content-Transfer-Encoding"), body)
	if err != nil {
		return err
	}
	rawDisposition := strings.TrimSpace(header.Get("Content-Disposition"))
	disposition, dispositionParams, dispositionErr := mime.ParseMediaType(rawDisposition)
	// Require a valid parse so malformed inline parameters (for example an
	// unquoted filename with spaces) stay attachments rather than body text.
	inlineDisposition := disposition == "inline" && dispositionErr == nil
	name := dispositionParams["filename"]
	if name == "" {
		name = params["name"]
	}
	contentID := strings.Trim(header.Get("Content-ID"), "<> ")
	if (rawDisposition == "" || inlineDisposition) && name == "" && contentID == "" && (mediaType == "text/plain" || mediaType == "text/html") {
		// Mail carries CRLF line breaks; TeamHub's bodies use LF.
		text := strings.ReplaceAll(string(content), "\r\n", "\n")
		if mediaType == "text/html" && msg.HTML == "" {
			msg.HTML = text
		} else if mediaType == "text/plain" && msg.Text == "" {
			msg.Text = text
		}
		return nil
	}
	msg.Attachments = append(msg.Attachments, Attachment{
		Name: name, ContentType: mediaType, ContentID: contentID, Inline: inlineDisposition, Data: content,
	})
	return nil
}

func decodeTransfer(encoding string, body io.Reader) ([]byte, error) {
	limited := io.LimitReader(body, 64<<20)
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "base64":
		raw, err := io.ReadAll(limited)
		if err != nil {
			return nil, err
		}
		decoded, err := base64.StdEncoding.DecodeString(strings.Join(strings.Fields(string(raw)), ""))
		if err != nil {
			return nil, errors.Join(ErrMalformedMessage, err)
		}
		return decoded, nil
	case "quoted-printable":
		return io.ReadAll(quotedprintable.NewReader(limited))
	default:
		return io.ReadAll(limited)
	}
}

func headerAddresses(header mail.Header, name string) []string {
	list, err := header.AddressList(name)
	if err != nil {
		return nil
	}
	addresses := make([]string, 0, len(list))
	for _, address := range list {
		addresses = append(addresses, address.Address)
	}
	return addresses
}

func addressList(addresses []string) (string, error) {
	formatted := make([]string, 0, len(addresses))
	for _, address := range addresses {
		if containsHeaderControl(address) {
			return "", fmt.Errorf("%w: email address contains forbidden control characters", ErrInvalidHeader)
		}
		trimmed := strings.TrimSpace(address)
		if trimmed == "" {
			return "", fmt.Errorf("%w: email address is empty", ErrInvalidHeader)
		}
		parsed, err := mail.ParseAddress(trimmed)
		if err != nil || containsHeaderControl(parsed.Address) || containsHeaderControl(parsed.Name) {
			return "", fmt.Errorf("%w: invalid email address", ErrInvalidHeader)
		}
		formatted = append(formatted, (&mail.Address{Address: parsed.Address}).String())
	}
	return strings.Join(formatted, ", "), nil
}

func quotedPrintable(text string) []byte {
	var out bytes.Buffer
	writer := quotedprintable.NewWriter(&out)
	_, _ = writer.Write([]byte(text))
	_ = writer.Close()
	return out.Bytes()
}

func newMessageID() string {
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	return "<" + hex.EncodeToString(raw) + "@linger.mail>"
}
