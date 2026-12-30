package sigv4

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"
)

const (
	// EmptyPayloadSHA256 is SHA-256 of the empty string.
	EmptyPayloadSHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	// UnsignedPayload signals streaming unsigned payload hashing in SigV4.
	UnsignedPayload = "UNSIGNED-PAYLOAD"
)

// AuthMode classifies how the incoming request was authenticated.
type AuthMode int

const (
	AuthNone AuthMode = iota
	AuthHeader
	AuthQuery
)

func (m AuthMode) String() string {
	switch m {
	case AuthHeader:
		return "header"
	case AuthQuery:
		return "query"
	default:
		return "none"
	}
}

// QueryParam holds a decoded query parameter pair.
type QueryParam struct {
	Key   string
	Value string
}

// DetectAuth determines whether a request carries header SigV4/V2 auth, presigned query auth, or no auth.
// It returns the authentication mode and any extracted access key ID.
func DetectAuth(headers http.Header, rawQuery string) (AuthMode, string) {
	if auth := strings.TrimSpace(headers.Get("Authorization")); auth != "" {
		return AuthHeader, extractAKFromAuthHeader(auth)
	}
	if rawQuery == "" {
		return AuthNone, ""
	}
	hasSignature := false
	var credentialRaw string
	for _, part := range strings.Split(rawQuery, "&") {
		if part == "" {
			continue
		}
		k, v, _ := strings.Cut(part, "=")
		dk, err := PercentDecode(k)
		if err != nil {
			dk = k
		}
		switch strings.ToLower(dk) {
		case "x-amz-signature":
			hasSignature = true
		case "x-amz-credential":
			credentialRaw = v
		}
	}
	if !hasSignature {
		return AuthNone, ""
	}
	var ak string
	if credentialRaw != "" {
		dc, err := PercentDecode(credentialRaw)
		if err != nil {
			dc = credentialRaw
		}
		ak, _, _ = strings.Cut(dc, "/")
		ak = strings.TrimSpace(ak)
	}
	return AuthQuery, ak
}

func extractAKFromAuthHeader(auth string) string {
	if strings.HasPrefix(strings.ToUpper(auth), "AWS4-HMAC-SHA256") {
		idx := strings.Index(auth, "Credential=")
		if idx < 0 {
			return ""
		}
		rest := auth[idx+len("Credential="):]
		cred, _, _ := strings.Cut(rest, ",")
		ak, _, _ := strings.Cut(strings.TrimSpace(cred), "/")
		return strings.TrimSpace(ak)
	}
	if len(auth) > 4 && strings.EqualFold(auth[:4], "AWS ") {
		ak, _, _ := strings.Cut(strings.TrimSpace(auth[4:]), ":")
		return strings.TrimSpace(ak)
	}
	return ""
}

// CleanAndCanonicalizeQuery drops incoming SigV4 query parameters and returns
// the RFC 3986 canonical query string alongside the remaining decoded parameters.
// Unlike url.ParseQuery, '+' is preserved as literal '+' rather than decoded to space.
func CleanAndCanonicalizeQuery(rawQuery string) (string, []QueryParam, error) {
	if rawQuery == "" {
		return "", nil, nil
	}
	type encodedPair struct {
		key   string
		value string
	}
	var params []QueryParam
	var pairs []encodedPair

	for _, part := range strings.Split(rawQuery, "&") {
		if part == "" {
			continue
		}
		rawKey, rawVal, _ := strings.Cut(part, "=")
		key, err := PercentDecode(rawKey)
		if err != nil {
			return "", nil, fmt.Errorf("invalid percent-encoding in query key: %w", err)
		}
		if isSigV4QueryParam(key) {
			continue
		}
		val, err := PercentDecode(rawVal)
		if err != nil {
			return "", nil, fmt.Errorf("invalid percent-encoding in query value: %w", err)
		}
		params = append(params, QueryParam{Key: key, Value: val})
		pairs = append(pairs, encodedPair{
			key:   EncodeRFC3986(key),
			value: EncodeRFC3986(val),
		})
	}

	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].key != pairs[j].key {
			return pairs[i].key < pairs[j].key
		}
		return pairs[i].value < pairs[j].value
	})

	var b strings.Builder
	for i, p := range pairs {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(p.key)
		b.WriteByte('=')
		b.WriteString(p.value)
	}
	return b.String(), params, nil
}

func isSigV4QueryParam(key string) bool {
	switch strings.ToLower(key) {
	case "x-amz-algorithm",
		"x-amz-credential",
		"x-amz-date",
		"x-amz-expires",
		"x-amz-signedheaders",
		"x-amz-signature",
		"x-amz-security-token":
		return true
	default:
		return false
	}
}

// PercentDecode decodes RFC 3986 %XX sequences without turning '+' into space.
func PercentDecode(s string) (string, error) {
	if !strings.ContainsRune(s, '%') {
		return s, nil
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] != '%' {
			b.WriteByte(s[i])
			continue
		}
		if i+2 >= len(s) {
			return "", fmt.Errorf("truncated percent-escape")
		}
		hi, ok1 := fromHex(s[i+1])
		lo, ok2 := fromHex(s[i+2])
		if !ok1 || !ok2 {
			return "", fmt.Errorf("invalid percent-escape %q", s[i:i+3])
		}
		b.WriteByte((hi << 4) | lo)
		i += 2
	}
	return b.String(), nil
}

func fromHex(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	default:
		return 0, false
	}
}

// EncodeRFC3986 encodes a string per RFC 3986 / S3 SigV4 rules (uppercase hex).
func EncodeRFC3986(s string) string {
	const hexDigits = "0123456789ABCDEF"
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexDigits[c>>4])
			b.WriteByte(hexDigits[c&0x0F])
		}
	}
	return b.String()
}

// SignRequest computes and applies an AWS4-HMAC-SHA256 Authorization header to req.
// canonicalURI must already be the exact wire URI path (preserving %2E, %2E%2E, //, etc.).
func SignRequest(req *http.Request, canonicalURI, canonicalQuery, payloadHash, accessKey, secretKey, region string, now time.Time) {
	amzDate := now.UTC().Format("20060102T150405Z")
	dateStamp := amzDate[:8]

	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)

	host := req.Host
	if host == "" {
		host = req.URL.Host
	}

	headerMap := map[string][]string{
		"host": {host},
	}
	for k, vals := range req.Header {
		lk := strings.ToLower(k)
		if lk == "authorization" || lk == "host" {
			continue
		}
		if lk == "content-md5" ||
			lk == "x-amz-date" ||
			lk == "x-amz-content-sha256" ||
			strings.HasPrefix(lk, "x-amz-") ||
			strings.HasPrefix(lk, "x-oss-") {
			headerMap[lk] = append(headerMap[lk], vals...)
		}
	}

	names := make([]string, 0, len(headerMap))
	for name := range headerMap {
		names = append(names, name)
	}
	sort.Strings(names)

	var canonicalHeaders strings.Builder
	for _, name := range names {
		vals := make([]string, 0, len(headerMap[name]))
		for _, v := range headerMap[name] {
			vals = append(vals, canonicalizeHeaderValue(v))
		}
		canonicalHeaders.WriteString(name)
		canonicalHeaders.WriteByte(':')
		canonicalHeaders.WriteString(strings.Join(vals, ","))
		canonicalHeaders.WriteByte('\n')
	}
	signedHeaders := strings.Join(names, ";")

	canonicalRequest := req.Method + "\n" +
		canonicalURI + "\n" +
		canonicalQuery + "\n" +
		canonicalHeaders.String() + "\n" +
		signedHeaders + "\n" +
		payloadHash

	scope := dateStamp + "/" + region + "/s3/aws4_request"
	stringToSign := "AWS4-HMAC-SHA256\n" +
		amzDate + "\n" +
		scope + "\n" +
		sha256Hex([]byte(canonicalRequest))

	kDate := hmacSHA256([]byte("AWS4"+secretKey), dateStamp)
	kRegion := hmacSHA256(kDate, region)
	kService := hmacSHA256(kRegion, "s3")
	kSigning := hmacSHA256(kService, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(kSigning, stringToSign))

	req.Header.Set("Authorization", fmt.Sprintf(
		"AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		accessKey, scope, signedHeaders, signature,
	))
}

func canonicalizeHeaderValue(v string) string {
	trimmed := strings.TrimSpace(v)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(trimmed))
	inSpace := false
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if c == ' ' || c == '\t' {
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		b.WriteByte(c)
		inSpace = false
	}
	return b.String()
}

func hmacSHA256(key []byte, data string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(data))
	return mac.Sum(nil)
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
