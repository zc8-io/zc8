// Chunk storage: S3-compatible (MinIO locally, per apps/docs/src/content/docs/engineering/nats-design.md §9's "garage (or
// MinIO) with bucket uploads"; the API is the same either way). A stored-but-not-yet-
// republished object is itself the durability guarantee across a service restart --
// Pending lists whatever's still in the bucket on startup so nothing a device already
// uploaded (and deleted locally per §7's "device deletes its file only after 2xx") gets lost
// if this service crashes between storing a chunk and finishing its republish to ingest.>.
package internal

import (
	"bytes"
	"context"
	"fmt"
	"io"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

type Storage struct {
	client *minio.Client
	bucket string
}

func NewStorage(endpoint, accessKey, secretKey, bucket string, useSSL bool) (*Storage, error) {
	client, err := minio.New(endpoint, &minio.Options{
		Creds:  credentials.NewStaticV4(accessKey, secretKey, ""),
		Secure: useSSL,
	})
	if err != nil {
		return nil, fmt.Errorf("minio client: %w", err)
	}
	return &Storage{client: client, bucket: bucket}, nil
}

// PutIfAbsent stores data under key, returning created=false (and doing nothing) if the key
// already exists -- the "200 if that key already exists" half of §7's 201/200 rule.
func (s *Storage) PutIfAbsent(ctx context.Context, key string, data []byte) (created bool, err error) {
	if _, err := s.client.StatObject(ctx, s.bucket, key, minio.StatObjectOptions{}); err == nil {
		return false, nil
	} else if resp := minio.ToErrorResponse(err); resp.Code != "NoSuchKey" {
		return false, fmt.Errorf("stat %s: %w", key, err)
	}
	_, err = s.client.PutObject(ctx, s.bucket, key, bytes.NewReader(data), int64(len(data)), minio.PutObjectOptions{})
	if err != nil {
		return false, fmt.Errorf("put %s: %w", key, err)
	}
	return true, nil
}

func (s *Storage) Get(ctx context.Context, key string) ([]byte, error) {
	obj, err := s.client.GetObject(ctx, s.bucket, key, minio.GetObjectOptions{})
	if err != nil {
		return nil, fmt.Errorf("get %s: %w", key, err)
	}
	defer obj.Close()
	return io.ReadAll(obj)
}

func (s *Storage) Delete(ctx context.Context, key string) error {
	return s.client.RemoveObject(ctx, s.bucket, key, minio.RemoveObjectOptions{})
}

// PendingKeys lists every object currently in the bucket (chunks stored but not yet
// republished -- see the package doc above).
func (s *Storage) PendingKeys(ctx context.Context) ([]string, error) {
	var keys []string
	for obj := range s.client.ListObjects(ctx, s.bucket, minio.ListObjectsOptions{Recursive: true}) {
		if obj.Err != nil {
			return nil, fmt.Errorf("list: %w", obj.Err)
		}
		keys = append(keys, obj.Key)
	}
	return keys, nil
}
