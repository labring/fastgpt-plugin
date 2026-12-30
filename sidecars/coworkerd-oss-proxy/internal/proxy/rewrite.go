package proxy

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/labring/fastgpt-plugin/sidecars/coworkerd-oss-proxy/internal/config"
	"github.com/labring/fastgpt-plugin/sidecars/coworkerd-oss-proxy/internal/sigv4"
)

// ParsedTarget holds the raw request-target components without path normalization.
type ParsedTarget struct {
	RawPath       string
	RawQuery      string
	Bucket        string
	RawObjectPath string
}

// ExtractRawTarget extracts the raw path and query directly from r.RequestURI
// so Go never collapses //, /./, or /../ before rewriting.
func ExtractRawTarget(r *http.Request) (rawPath, rawQuery string) {
	target := r.RequestURI
	if target == "" && r.URL != nil {
		rawPath = r.URL.EscapedPath()
		rawQuery = r.URL.RawQuery
		return rawPath, rawQuery
	}
	// Strip absolute-form scheme/host if present (rare).
	if strings.HasPrefix(target, "http://") || strings.HasPrefix(target, "https://") {
		if idx := strings.Index(target, "://"); idx >= 0 {
			rest := target[idx+3:]
			if slash := strings.IndexByte(rest, '/'); slash >= 0 {
				target = rest[slash:]
			} else {
				target = "/"
			}
		}
	}
	rawPath, rawQuery, _ = strings.Cut(target, "?")
	if rawPath == "" {
		rawPath = "/"
	}
	return rawPath, rawQuery
}

// ParsePathStyleTarget splits a path-style request-target /<bucket>/<key> into
// bucket and raw object path without decoding or normalizing any segments.
func ParsePathStyleTarget(rawPath, rawQuery string) (ParsedTarget, error) {
	if !strings.HasPrefix(rawPath, "/") {
		return ParsedTarget{}, fmt.Errorf("request path must start with '/'")
	}
	trimmed := rawPath[1:]
	if trimmed == "" {
		return ParsedTarget{}, fmt.Errorf("missing bucket segment in path-style request")
	}

	var bucket, objectPath string
	if slash := strings.IndexByte(trimmed, '/'); slash >= 0 {
		bucket = trimmed[:slash]
		objectPath = trimmed[slash:]
	} else {
		bucket = trimmed
		objectPath = "/"
	}
	if !config.ValidateBucketName(bucket) {
		return ParsedTarget{}, fmt.Errorf("invalid bucket name")
	}

	return ParsedTarget{
		RawPath:       rawPath,
		RawQuery:      rawQuery,
		Bucket:        bucket,
		RawObjectPath: objectPath,
	}, nil
}

// BuildUpstreamURL builds a virtual-hosted style URL while keeping rawObjectPath
// verbatim on the wire (no double-decoding, no cleaning of //, %2E, %2E%2E, ./, ../).
func BuildUpstreamURL(upstreamBase *url.URL, bucket, rawObjectPath, canonicalQuery string) *url.URL {
	host := bucket + "." + upstreamBase.Host
	u := &url.URL{
		Scheme:   upstreamBase.Scheme,
		Host:     host,
		RawQuery: canonicalQuery,
	}

	decodedPath, err := sigv4.PercentDecode(rawObjectPath)
	if err == nil {
		u.Path = decodedPath
		u.RawPath = rawObjectPath
		if u.EscapedPath() == rawObjectPath {
			return u
		}
	}

	// Fallback if rawObjectPath contains non-hex '%' sequences that url.URL.EscapedPath rejects.
	if !strings.HasPrefix(rawObjectPath, "//") {
		u.Path = ""
		u.RawPath = ""
		u.Opaque = rawObjectPath
		return u
	}

	// Preserve leading double slash as best as possible without cleaning.
	u.Path = rawObjectPath
	u.RawPath = rawObjectPath
	return u
}

// HasQueryParam reports whether a parameter with the given exact key exists.
func HasQueryParam(params []sigv4.QueryParam, key string) bool {
	for _, p := range params {
		if p.Key == key {
			return true
		}
	}
	return false
}

// QueryParamValue returns the first value for key, or empty string if absent.
func QueryParamValue(params []sigv4.QueryParam, key string) string {
	for _, p := range params {
		if p.Key == key {
			return p.Value
		}
	}
	return ""
}

// IsConditionalCreateRewrite reports whether the request must rewrite
// If-None-Match: * to x-oss-forbid-overwrite: true.
// Applies only to PutObject and CompleteMultipartUpload.
func IsConditionalCreateRewrite(method, rawObjectPath string, params []sigv4.QueryParam, headers http.Header) bool {
	if strings.TrimSpace(headers.Get("If-None-Match")) != "*" {
		return false
	}
	if rawObjectPath == "/" {
		return false
	}
	switch method {
	case http.MethodPut:
		// Exclude UploadPart (?partNumber=...&uploadId=...).
		return !HasQueryParam(params, "uploadId")
	case http.MethodPost:
		// Only CompleteMultipartUpload (?uploadId=... without ?uploads).
		return HasQueryParam(params, "uploadId") && !HasQueryParam(params, "uploads")
	default:
		return false
	}
}

// IsCreateBucketRequest reports whether the request is PUT /<bucket> with no query params.
func IsCreateBucketRequest(method, rawObjectPath string, params []sigv4.QueryParam) bool {
	return method == http.MethodPut && rawObjectPath == "/" && len(params) == 0
}

// IsListMultipartUploadsWithMarkers reports whether the response requires
// empty <KeyMarker>/<UploadIdMarker> echo repair.
func IsListMultipartUploadsWithMarkers(method, rawObjectPath string, params []sigv4.QueryParam, statusCode int) (keyMarker, uploadIDMarker string, ok bool) {
	if method != http.MethodGet || rawObjectPath != "/" || statusCode != http.StatusOK {
		return "", "", false
	}
	if !HasQueryParam(params, "uploads") {
		return "", "", false
	}
	km := QueryParamValue(params, "key-marker")
	um := QueryParamValue(params, "upload-id-marker")
	if km == "" && um == "" {
		return "", "", false
	}
	return km, um, true
}

type bytePatch struct {
	start       int
	end         int
	replacement string
}

func applyPatches(src []byte, patches []bytePatch) []byte {
	if len(patches) == 0 {
		return src
	}
	var out bytes.Buffer
	out.Grow(len(src) + 128)
	cursor := 0
	for _, p := range patches {
		if p.start < cursor || p.end > len(src) || p.start > p.end {
			return src
		}
		out.Write(src[cursor:p.start])
		out.WriteString(p.replacement)
		cursor = p.end
	}
	out.Write(src[cursor:])
	return out.Bytes()
}

// RewriteConflictXML rewrites depth-1 <Code>FileAlreadyExists</Code> inside <Error>
// to <Code>PreconditionFailed</Code>, preserving all other bytes verbatim.
func RewriteConflictXML(body []byte) ([]byte, bool) {
	if len(body) == 0 {
		return body, false
	}
	dec := xml.NewDecoder(bytes.NewReader(body))
	depth := 0
	inError := false
	inCode := false
	codeStart := -1
	var codeText strings.Builder
	var patches []bytePatch

	for {
		prevOffset := int(dec.InputOffset())
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return body, false
		}
		afterOffset := int(dec.InputOffset())

		switch t := tok.(type) {
		case xml.StartElement:
			depth++
			if depth == 1 {
				inError = t.Name.Local == "Error"
			} else if depth == 2 && inError && t.Name.Local == "Code" {
				lt := bytes.IndexByte(body[prevOffset:afterOffset], '<')
				if lt >= 0 {
					inCode = true
					codeStart = prevOffset + lt
					codeText.Reset()
				}
			}
		case xml.CharData:
			if inCode && depth == 2 {
				codeText.Write(t)
			}
		case xml.EndElement:
			if inCode && depth == 2 && t.Name.Local == "Code" {
				if strings.TrimSpace(codeText.String()) == "FileAlreadyExists" {
					patches = append(patches, bytePatch{
						start:       codeStart,
						end:         afterOffset,
						replacement: "<Code>PreconditionFailed</Code>",
					})
				}
				inCode = false
				codeStart = -1
			}
			if depth == 1 {
				inError = false
			}
			depth--
		}
	}

	if len(patches) == 0 {
		return body, false
	}
	return applyPatches(body, patches), true
}

// PatchListMultipartUploadsXML fills empty <KeyMarker></KeyMarker> / <KeyMarker/>
// and <UploadIdMarker></UploadIdMarker> / <UploadIdMarker/> elements in
// ListMultipartUploadsResult with XML-escaped request marker values.
// Non-empty markers returned by upstream are never modified.
func PatchListMultipartUploadsXML(body []byte, keyMarker, uploadIDMarker string) ([]byte, bool) {
	if len(body) == 0 || (keyMarker == "" && uploadIDMarker == "") {
		return body, false
	}
	dec := xml.NewDecoder(bytes.NewReader(body))
	depth := 0
	inRoot := false
	inTarget := ""
	targetStart := -1
	var targetText strings.Builder
	var patches []bytePatch

	for {
		prevOffset := int(dec.InputOffset())
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return body, false
		}
		afterOffset := int(dec.InputOffset())

		switch t := tok.(type) {
		case xml.StartElement:
			depth++
			if depth == 1 {
				inRoot = t.Name.Local == "ListMultipartUploadsResult"
			} else if depth == 2 && inRoot && (t.Name.Local == "KeyMarker" || t.Name.Local == "UploadIdMarker") {
				lt := bytes.IndexByte(body[prevOffset:afterOffset], '<')
				if lt >= 0 {
					inTarget = t.Name.Local
					targetStart = prevOffset + lt
					targetText.Reset()
				}
			}
		case xml.CharData:
			if inTarget != "" && depth == 2 {
				targetText.Write(t)
			}
		case xml.EndElement:
			if inTarget != "" && depth == 2 && t.Name.Local == inTarget {
				if targetText.String() == "" {
					switch inTarget {
					case "KeyMarker":
						if keyMarker != "" {
							patches = append(patches, bytePatch{
								start:       targetStart,
								end:         afterOffset,
								replacement: "<KeyMarker>" + xmlEscapeText(keyMarker) + "</KeyMarker>",
							})
						}
					case "UploadIdMarker":
						if uploadIDMarker != "" {
							patches = append(patches, bytePatch{
								start:       targetStart,
								end:         afterOffset,
								replacement: "<UploadIdMarker>" + xmlEscapeText(uploadIDMarker) + "</UploadIdMarker>",
							})
						}
					}
				}
				inTarget = ""
				targetStart = -1
			}
			if depth == 1 {
				inRoot = false
			}
			depth--
		}
	}

	if len(patches) == 0 {
		return body, false
	}
	return applyPatches(body, patches), true
}

func xmlEscapeText(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}
