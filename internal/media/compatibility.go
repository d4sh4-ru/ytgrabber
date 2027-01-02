package media

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"ytgrabber/internal/tools"
)

// Only local container demuxers; a malformed playlist must not turn a library
// check into an arbitrary network request or read another local file.
const localFormats = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpegts,mpeg,asf"

type Compatibility struct {
	Compatible      bool    `json:"compatible"`
	CanConvert      bool    `json:"canConvert"`
	Format          string  `json:"format"`
	VideoCodec      string  `json:"videoCodec"`
	PixelFormat     string  `json:"pixelFormat"`
	AudioCodec      string  `json:"audioCodec"`
	DurationSeconds float64 `json:"durationSeconds"`
	SizeBytes       int64   `json:"sizeBytes"`
	Reason          string  `json:"reason"`
	Revision        string  `json:"revision"`
}

type probeStream struct {
	Index       int    `json:"index"`
	Type        string `json:"codec_type"`
	Codec       string `json:"codec_name"`
	Tag         string `json:"codec_tag_string"`
	Pixel       string `json:"pix_fmt"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	Disposition struct {
		Attached int `json:"attached_pic"`
	} `json:"disposition"`
}

type probeResult struct {
	Streams []probeStream `json:"streams"`
	Format  struct {
		Name     string `json:"format_name"`
		Duration string `json:"duration"`
		Size     string `json:"size"`
		Tags     struct {
			Brand string `json:"major_brand"`
		} `json:"tags"`
	} `json:"format"`
}

// Limited output avoids allocating unbounded memory on malicious or corrupt input.
type boundedBuffer struct{ bytes.Buffer }

func (b *boundedBuffer) Write(p []byte) (int, error) {
	if len(p) > 256*1024-b.Len() {
		return 0, errors.New("ffprobe output exceeds limit")
	}
	return b.Buffer.Write(p)
}

type MediaProbe struct {
	Info  Compatibility
	video probeStream
	audio []probeStream
}

func ProbeCompatibility(ctx context.Context, set tools.Set, path string, expectedSize int64) (MediaProbe, error) {
	var result MediaProbe
	if !set.Ffprobe.Found {
		return result, errors.New("ffprobe не установлен")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := set.Command(ctx, set.Ffprobe.Path,
		"-v", "error", "-protocol_whitelist", "file", "-format_whitelist", localFormats,
		"-show_entries", "format=format_name,duration,size:format_tags=major_brand:stream=index,codec_type,codec_name,codec_tag_string,pix_fmt,width,height:stream_disposition=attached_pic",
		"-of", "json", "-i", path)
	var out boundedBuffer
	cmd.Stdout = &out
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		return result, errors.New("не удалось прочитать форматы файла через ffprobe")
	}
	var probe probeResult
	if err := json.Unmarshal(out.Bytes(), &probe); err != nil {
		return result, errors.New("ffprobe вернул неполные данные")
	}
	dur, err := strconv.ParseFloat(probe.Format.Duration, 64)
	size, sizeErr := strconv.ParseInt(probe.Format.Size, 10, 64)
	if err != nil || math.IsNaN(dur) || math.IsInf(dur, 0) || dur <= 0 ||
		sizeErr != nil || size != expectedSize || size <= 0 {
		return result, errors.New("не удалось подтвердить длительность и размер исходного файла")
	}
	return classifyProbe(probe, path, dur, size), nil
}

func classifyProbe(probe probeResult, path string, duration float64, size int64) MediaProbe {
	result := MediaProbe{Info: Compatibility{Format: probe.Format.Name, DurationSeconds: duration, SizeBytes: size, CanConvert: true}}
	realVideos := 0
	unsupported := false
	for _, stream := range probe.Streams {
		switch {
		case stream.Type == "video" && stream.Disposition.Attached == 0:
			realVideos++
			result.video = stream
		case stream.Type == "audio":
			result.audio = append(result.audio, stream)
		default:
			// Don't silently drop subtitle, data, attached-picture or additional tracks
			// from a file being replaced rather than a disposable playback copy.
			unsupported = true
		}
	}
	info := &result.Info
	info.VideoCodec = result.video.Codec
	info.PixelFormat = result.video.Pixel
	audioCodecs := make([]string, 0, len(result.audio))
	audioCompatible := true
	for _, stream := range result.audio {
		audioCodecs = append(audioCodecs, stream.Codec)
		if stream.Codec != "aac" {
			audioCompatible = false
		}
	}
	info.AudioCodec = strings.Join(audioCodecs, ", ")
	mp4 := strings.Contains(","+probe.Format.Name+",", ",mp4,") &&
		strings.EqualFold(filepath.Ext(path), ".mp4") && strings.TrimSpace(probe.Format.Tags.Brand) != "qt"
	videoCompatible := result.video.Codec == "h264" && result.video.Pixel == "yuv420p" &&
		result.video.Tag == "avc1" && result.video.Width > 0 && result.video.Height > 0
	info.Compatible = mp4 && realVideos == 1 && videoCompatible && audioCompatible
	switch {
	case info.Compatible:
		info.CanConvert = false
		info.Reason = "MP4, H.264 (8 бит, yuv420p), AAC или без звука"
	case realVideos != 1 || result.video.Width <= 0 || result.video.Height <= 0:
		info.CanConvert = false
		info.Reason = "не удалось определить единственную видеодорожку"
	case unsupported:
		info.CanConvert = false
		info.Reason = "в файле есть дополнительные дорожки, которые нельзя безопасно потерять при замене"
	default:
		var reasons []string
		if !mp4 {
			reasons = append(reasons, "контейнер не MP4")
		}
		if !videoCompatible {
			reasons = append(reasons, "видеодорожка не H.264 (8 бит, yuv420p, avc1)")
		}
		if !audioCompatible {
			reasons = append(reasons, "звуковая дорожка не AAC")
		}
		info.Reason = strings.Join(reasons, "; ")
	}
	return result
}

// CompatibilityArgs copies each compatible track, converting only those that
// need it. Keep all audio streams; no silent dropping of extra tracks.
func (probe MediaProbe) CompatibilityArgs(input, output string) []string {
	args := []string{"-hide_banner", "-nostdin", "-v", "error", "-xerror", "-y",
		"-protocol_whitelist", "file", "-format_whitelist", localFormats,
		"-threads", "2", "-i", input, "-map", fmt.Sprintf("0:%d", probe.video.Index)}
	for _, audio := range probe.audio {
		args = append(args, "-map", fmt.Sprintf("0:%d", audio.Index))
	}
	if probe.video.Codec == "h264" && probe.video.Pixel == "yuv420p" {
		args = append(args, "-c:v", "copy")
	} else {
		args = append(args, "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p",
			"-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-threads:v", "2", "-filter_threads", "1", "-filter_complex_threads", "1")
	}
	args = append(args, "-tag:v", "avc1")
	for i, audio := range probe.audio {
		suffix := fmt.Sprintf(":a:%d", i)
		if audio.Codec == "aac" {
			args = append(args, "-c"+suffix, "copy")
		} else {
			args = append(args, "-c"+suffix, "aac", "-profile"+suffix, "aac_low", "-b"+suffix, "160k", "-threads"+suffix, "1")
		}
	}
	return append(args, "-map_metadata", "0", "-map_chapters", "0", "-movflags", "+faststart", "-f", "mp4", output)
}

func (original MediaProbe) ValidateOutput(output MediaProbe) error {
	if !output.Info.Compatible || output.Info.SizeBytes <= 0 || len(original.audio) != len(output.audio) {
		return errors.New("созданный файл не прошёл проверку форматов или числа дорожек")
	}
	delta := math.Abs(original.Info.DurationSeconds - output.Info.DurationSeconds)
	tolerance := math.Max(0.25, math.Min(2, original.Info.DurationSeconds*0.01))
	if delta > tolerance {
		return errors.New("длительность созданного файла отличается от оригинала")
	}
	return nil
}

// ValidateDecodedMP4 actually reads and decodes each selected output stream.
// ffprobe confirms structure, duration and codecs but cannot rule out damaged
// copied packets. This final read is intentionally full-length before replacement.
func ValidateDecodedMP4(ctx context.Context, set tools.Set, path string) error {
	cmd := set.Command(ctx, set.Ffmpeg.Path,
		"-hide_banner", "-nostdin", "-v", "error", "-xerror",
		"-protocol_whitelist", "file", "-format_whitelist", localFormats,
		"-threads", "2", "-i", path, "-map", "0:v:0", "-map", "0:a?",
		"-filter_threads", "1", "-filter_complex_threads", "1", "-threads", "2",
		"-f", "null", "-")
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		return errors.New("проверочное декодирование созданного MP4 не прошло")
	}
	return nil
}
