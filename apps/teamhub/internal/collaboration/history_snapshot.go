package collaboration

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	historyPageSize         = 200
	historyBatchSize        = 500
	maxHistorySnapshotBytes = 100 << 20
	historyMaxBatchBytes    = 16 << 20
)

// ErrHistoryTooLarge reports a conversation over the sharing limit of 10,000 messages or 100 MB.
var ErrHistoryTooLarge = errors.New("this conversation is too large to share")

type historyCard struct {
	Title       string `json:"title"`
	Description string `json:"description"`
	Status      string `json:"status"`
}

type historyAttachment struct {
	ID           string `json:"id"`
	Filename     string `json:"filename"`
	MediaType    string `json:"media_type"`
	SizeBytes    int64  `json:"size_bytes"`
	ImageAssetID string `json:"image_asset_id,omitempty"`
}

type historyMessage struct {
	ID          string                   `json:"id"`
	Position    int64                    `json:"position"`
	Author      httpapi.ActorRef         `json:"author"`
	AvatarImage string                   `json:"avatar_image,omitempty"`
	Body        string                   `json:"body"`
	Segments    []httpapi.MessageSegment `json:"segments"`
	CreatedAt   time.Time                `json:"created_at"`
	Attachments []historyAttachment      `json:"attachments"`
	Card        *historyCard             `json:"card,omitempty"`
}

// Copy only Human-visible presentation fields. No authorization URLs, commands,
// provider state, task inputs, or future mutable records enter the public DTO.
func historyCardPresentation(raw json.RawMessage) *historyCard {
	if len(raw) == 0 {
		return nil
	}
	var value map[string]any
	if json.Unmarshal(raw, &value) != nil {
		return nil
	}
	result := &historyCard{}
	for _, key := range []string{"title", "summary", "question", "intent"} {
		if v, ok := value[key].(string); ok && v != "" {
			result.Title = v
			break
		}
	}
	for _, key := range []string{"completion_summary", "description", "body", "prompt"} {
		if v, ok := value[key].(string); ok {
			result.Description = v
			break
		}
	}
	for _, key := range []string{"review_status", "request_status", "coordination_status", "registration_status", "status"} {
		if v, ok := value[key].(string); ok {
			result.Status = v
			break
		}
	}
	for _, key := range []string{"work_item", "agent_registration"} {
		if item, ok := value[key].(map[string]any); ok {
			if v, ok := item["title"].(string); ok {
				result.Title = v
			}
			if v, ok := item["name"].(string); ok && result.Title == "" {
				result.Title = v
			}
			if v, ok := item["description"].(string); ok && result.Description == "" {
				result.Description = v
			}
			if v, ok := item["status"].(string); ok && result.Status == "" {
				result.Status = v
			}
		}
	}

	return result
}

type historyDocVersionKey struct {
	tenantID  string
	versionID string
}

type historyAssetBatch struct {
	ids        []string
	mediaTypes []string
	contents   [][]byte
	bytes      int64
}

func (b *historyAssetBatch) add(id, mediaType string, content []byte) {
	b.ids = append(b.ids, id)
	b.mediaTypes = append(b.mediaTypes, mediaType)
	b.contents = append(b.contents, content)
	b.bytes += int64(len(content))
}

func (b *historyAssetBatch) flush(ctx context.Context, q *store.Queries, shareID string) error {
	if len(b.ids) == 0 {
		return nil
	}
	err := q.CreateRoomHistoryShareAssets(ctx, store.CreateRoomHistoryShareAssetsParams{
		ShareID:    shareID,
		Ids:        b.ids,
		MediaTypes: b.mediaTypes,
		Contents:   b.contents,
	})
	b.ids = nil
	b.mediaTypes = nil
	b.contents = nil
	b.bytes = 0
	return err
}

type historyMessageBatch struct {
	positions     []int64
	messageIDs    []string
	presentations []string
	bytes         int64
}

func (b *historyMessageBatch) add(position int64, messageID string, presentation []byte) {
	b.positions = append(b.positions, position)
	b.messageIDs = append(b.messageIDs, messageID)
	b.presentations = append(b.presentations, string(presentation))
	b.bytes += int64(len(presentation))
}

func (b *historyMessageBatch) flush(ctx context.Context, q *store.Queries, shareID string) error {
	if len(b.positions) == 0 {
		return nil
	}
	err := q.CreateRoomHistoryShareMessages(ctx, store.CreateRoomHistoryShareMessagesParams{
		ShareID:       shareID,
		Positions:     b.positions,
		MessageIds:    b.messageIDs,
		Presentations: b.presentations,
	})
	b.positions = nil
	b.messageIDs = nil
	b.presentations = nil
	b.bytes = 0
	return err
}

func (s *Service) copyRoomHistory(ctx context.Context, q *store.Queries, accountID, roomID, shareID string) (int, error) {
	return s.copyRoomHistoryChunked(ctx, q, accountID, roomID, shareID, historyBatchSize)
}

func (s *Service) copyRoomHistoryChunked(ctx context.Context, q *store.Queries, accountID, roomID, shareID string, batchSize int) (int, error) {
	if batchSize <= 0 {
		batchSize = historyBatchSize
	}
	// Use the same Human timeline query and immutable attachment versions as Chat.
	var pages [][]store.ListMessagesForRoomAccountRow
	totalRows := 0
	var sourceBytes int64
	cursor := ""
	for {
		rows, err := q.ListMessagesForRoomAccount(ctx, store.ListMessagesForRoomAccountParams{RoomID: roomID, AccountID: accountID, Cursor: cursor, PageLimit: historyPageSize})
		if err != nil {
			return 0, err
		}
		if len(rows) == 0 {
			break
		}
		// Bound the preloaded source as well as the final snapshot.
		for _, row := range rows {
			sourceBytes += int64(len(row.Body) + len(row.Segments))
			if sourceBytes > maxHistorySnapshotBytes {
				return 0, ErrHistoryTooLarge
			}
		}
		totalRows += len(rows)
		if totalRows > 10000 {
			return 0, ErrHistoryTooLarge
		}
		pages = append(pages, rows)
		nextCursor := rows[0].ID
		if nextCursor == "" || nextCursor == cursor || len(rows) < historyPageSize {
			break
		}
		cursor = nextCursor
	}
	// Flatten pages chronologically in O(N) while dropping Room notices.
	all := make([]store.ListMessagesForRoomAccountRow, 0, totalRows)
	for i := len(pages) - 1; i >= 0; i-- {
		for _, row := range pages[i] {
			if row.MessageKind != "room_notice" {
				all = append(all, row)
			}
		}
	}
	if len(all) == 0 {
		return 0, nil
	}

	var totalBytes int64
	avatars := make(map[store.GetHumanActorAvatarImageParams]string)
	assetsBatch := historyAssetBatch{
		ids:        make([]string, 0, min(batchSize, len(all))),
		mediaTypes: make([]string, 0, min(batchSize, len(all))),
		contents:   make([][]byte, 0, min(batchSize, len(all))),
	}
	messagesBatch := historyMessageBatch{
		positions:     make([]int64, 0, min(batchSize, len(all))),
		messageIDs:    make([]string, 0, min(batchSize, len(all))),
		presentations: make([]string, 0, min(batchSize, len(all))),
	}

	for start := 0; start < len(all); start += batchSize {
		chunk := all[start:min(start+batchSize, len(all))]
		ids := make([]string, len(chunk))
		cardIDsByTenant := make(map[string][]string)
		cardTenants := make([]string, 0, 1)
		for i, message := range chunk {
			ids[i] = message.ID
			if message.HasCard {
				if _, exists := cardIDsByTenant[message.TenantID]; !exists {
					cardTenants = append(cardTenants, message.TenantID)
				}
				cardIDsByTenant[message.TenantID] = append(cardIDsByTenant[message.TenantID], message.ID)
			}
		}

		attachments, err := q.ListMessageAttachments(ctx, ids)
		if err != nil {
			return 0, err
		}
		// Preserve the query's per-message segment visibility and attachment order.
		files := make(map[string][]store.ListMessageAttachmentsRow)
		for _, file := range attachments {
			files[file.MessageID] = append(files[file.MessageID], file)
		}

		cards := make(map[string]json.RawMessage)
		for _, tenantID := range cardTenants {
			projected, err := typedcard.SnapshotCards(ctx, q, tenantID, cardIDsByTenant[tenantID])
			if err != nil {
				return 0, err
			}
			for msgID, raw := range projected {
				cards[msgID] = raw
			}
		}

		objectKeys, err := prefetchHistoryDocumentVersions(ctx, q, chunk, files, batchSize)
		if err != nil {
			return 0, err
		}

		for offset, row := range chunk {
			index := start + offset
			content, err := storedMessageContent(row.Body, row.Segments)
			if err != nil {
				return 0, err
			}
			author := store.Actor{ID: row.AuthorActorID, TenantID: row.TenantID, Kind: row.AuthorKind, DisplayName: row.AuthorDisplayName}
			model := historyMessage{ID: row.ID, Position: int64(index + 1), Author: ActorRef(author), Body: content.rawMessage, Segments: content.segments, CreatedAt: row.CreatedAt.Time, Attachments: []historyAttachment{}}
			if row.HasCard {
				model.Card = historyCardPresentation(cards[row.ID])
			}
			for _, file := range files[row.ID] {
				item := historyAttachment{ID: file.ID, Filename: file.Filename, MediaType: file.MediaType, SizeBytes: file.SizeBytes}
				if file.Available && safeHistoryImage(file.MediaType) {
					if file.SizeBytes < 0 {
						return 0, errors.New("image content size is invalid")
					}
					objectKey, ok := objectKeys[historyDocVersionKey{tenantID: row.TenantID, versionID: file.DocumentVersionID}]
					if !ok {
						return 0, pgx.ErrNoRows
					}
					totalBytes += file.SizeBytes
					if totalBytes > maxHistorySnapshotBytes {
						return 0, ErrHistoryTooLarge
					}
					source, err := s.artifacts.Open(ctx, objectKey)
					if err != nil {
						return 0, err
					}
					data, readErr := io.ReadAll(io.LimitReader(source, file.SizeBytes+1))
					closeErr := source.Close()
					if readErr != nil {
						return 0, readErr
					}
					if closeErr != nil {
						return 0, closeErr
					}
					if int64(len(data)) != file.SizeBytes {
						return 0, errors.New("image content size changed")
					}
					item.ImageAssetID = file.ID
					assetsBatch.add(file.ID, file.MediaType, data)
					if len(assetsBatch.ids) >= batchSize || assetsBatch.bytes >= historyMaxBatchBytes {
						if err := assetsBatch.flush(ctx, q, shareID); err != nil {
							return 0, err
						}
					}
				}
				model.Attachments = append(model.Attachments, item)
			}
			if row.AuthorKind == "human" {
				key := store.GetHumanActorAvatarImageParams{TenantID: row.TenantID, ActorID: row.AuthorActorID}
				avatar, ok := avatars[key]
				if !ok {
					avatar, err = q.GetHumanActorAvatarImage(ctx, key)
					if err != nil && !errors.Is(err, pgx.ErrNoRows) {
						return 0, err
					}
					// Empty results are stable for the lifetime of this snapshot too.
					avatars[key] = avatar
				}
				if strings.HasPrefix(avatar, "data:image/png;base64,") || strings.HasPrefix(avatar, "data:image/jpeg;base64,") {
					model.AvatarImage = avatar
				}
			}
			data, err := json.Marshal(model)
			if err != nil {
				return 0, err
			}
			totalBytes += int64(len(data))
			if totalBytes > maxHistorySnapshotBytes {
				return 0, ErrHistoryTooLarge
			}
			messagesBatch.add(model.Position, row.ID, data)
			if len(messagesBatch.positions) >= batchSize || messagesBatch.bytes >= historyMaxBatchBytes {
				if err := assetsBatch.flush(ctx, q, shareID); err != nil {
					return 0, err
				}
				if err := messagesBatch.flush(ctx, q, shareID); err != nil {
					return 0, err
				}
			}
		}
	}

	if err := assetsBatch.flush(ctx, q, shareID); err != nil {
		return 0, err
	}
	if err := messagesBatch.flush(ctx, q, shareID); err != nil {
		return 0, err
	}
	return len(all), nil
}

func prefetchHistoryDocumentVersions(
	ctx context.Context,
	q *store.Queries,
	chunk []store.ListMessagesForRoomAccountRow,
	files map[string][]store.ListMessageAttachmentsRow,
	batchSize int,
) (map[historyDocVersionKey]string, error) {
	seen := make(map[historyDocVersionKey]struct{})
	idsByTenant := make(map[string][]string)
	tenants := make([]string, 0, 1)
	for _, row := range chunk {
		for _, file := range files[row.ID] {
			if !file.Available || !safeHistoryImage(file.MediaType) {
				continue
			}
			if file.SizeBytes < 0 {
				return nil, errors.New("image content size is invalid")
			}
			key := historyDocVersionKey{tenantID: row.TenantID, versionID: file.DocumentVersionID}
			if _, ok := seen[key]; ok {
				continue
			}
			seen[key] = struct{}{}
			if _, ok := idsByTenant[row.TenantID]; !ok {
				tenants = append(tenants, row.TenantID)
			}
			idsByTenant[row.TenantID] = append(idsByTenant[row.TenantID], file.DocumentVersionID)
		}
	}
	if len(seen) == 0 {
		return nil, nil
	}
	objectKeys := make(map[historyDocVersionKey]string, len(seen))
	for _, tenantID := range tenants {
		ids := idsByTenant[tenantID]
		for start := 0; start < len(ids); start += batchSize {
			sub := ids[start:min(start+batchSize, len(ids))]
			rows, err := q.ListDocumentVersionContentObjectIDsByTenant(ctx, store.ListDocumentVersionContentObjectIDsByTenantParams{
				TenantID: tenantID,
				Ids:      sub,
			})
			if err != nil {
				return nil, err
			}
			for _, row := range rows {
				objectKeys[historyDocVersionKey{tenantID: tenantID, versionID: row.ID}] = row.ContentObjectID
			}
		}
	}
	return objectKeys, nil
}

func safeHistoryImage(mediaType string) bool {
	switch mediaType {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return true
	}
	return false
}
