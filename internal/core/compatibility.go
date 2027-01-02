package core

import (
	"context"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"ytgrabber/internal/media"
	"ytgrabber/internal/model"
	"ytgrabber/internal/storage"
	"ytgrabber/internal/tools"
)

var ErrCompatibilityBusy = errors.New("дождитесь завершения текущей загрузки или подготовки видео")
var ErrCompatibilityChanged = errors.New("файл изменился после проверки; проверьте его повторно")

type CompatibilityJob struct {
	VideoID string `json:"videoId"`
	State   string `json:"state" enum:"idle,running,done,error,canceled"`
	Changed bool   `json:"changed"`
	Error   string `json:"error,omitempty"`
	Warning string `json:"warning,omitempty"`
}

type compatibilityTask struct {
	user    UserID
	videoID string
	cancel  context.CancelFunc
	done    chan struct{}
}

type compatibilitySource struct {
	video    *model.VideoRecord
	path     string
	info     os.FileInfo
	revision string
	tools    tools.Set
}

func compatibilityKey(user UserID, id string) string { return string(user) + "\x00" + id }

// compatibilitySourceLocked resolves only a library-owned regular video inside
// that user's downloads directory. No request path or symlink can select media
// outside the owner directory. Caller holds a.mu.
func (a *App) compatibilitySourceLocked(user UserID, id string) (compatibilitySource, error) {
	var source compatibilitySource
	video, err := a.db.GetVideo(string(user), id)
	if err != nil {
		return source, err
	}
	if video.MediaKind != model.MediaVideo {
		return source, errors.New("подготовка доступна только для видео")
	}
	root, err := filepath.Abs(a.downloadsDirLocked(user))
	if err != nil {
		return source, errors.New("папка загрузок недоступна")
	}
	path, err := filepath.Abs(video.FilePath)
	if err != nil {
		return source, errors.New("файл недоступен")
	}
	rel, err := filepath.Rel(root, path)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return source, errors.New("файл находится вне папки загрузок пользователя")
	}
	// The local/admin account owns the top-level downloads directory, not
	// other users' subdirectories. Downloads for this account are direct files.
	if user == LocalUser && filepath.Dir(rel) != "." {
		return source, errors.New("файл находится вне папки загрузок пользователя")
	}
	canonicalRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return source, errors.New("папка загрузок недоступна")
	}
	if user != LocalUser {
		base, err := filepath.Abs(a.settings.DownloadsDir)
		if err != nil {
			return source, errors.New("папка загрузок недоступна")
		}
		base, err = filepath.EvalSymlinks(base)
		if err != nil || canonicalRoot != filepath.Join(base, userDirName(user)) {
			return source, errors.New("папка пользователя недоступна или является символической ссылкой")
		}
	}
	// The root itself may be a configured symlink. No nested symlink or
	// symlink file is accepted even if it happens to point inside the root.
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || resolved != filepath.Join(canonicalRoot, rel) {
		return source, errors.New("файл недоступен или является символической ссылкой")
	}
	info, err := os.Lstat(resolved)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return source, errors.New("видеофайл отсутствует или пуст")
	}
	source = compatibilitySource{video: video, path: resolved, info: info,
		revision: mediaRevision(video, video.FilePath, info), tools: a.tools}
	return source, nil
}

func (a *App) ProbeVideoCompatibility(ctx context.Context, user UserID, id string) (media.Compatibility, error) {
	if err := a.ensureReady(); err != nil {
		return media.Compatibility{}, err
	}
	a.mu.RLock()
	source, err := a.compatibilitySourceLocked(user, id)
	a.mu.RUnlock()
	if err != nil {
		return media.Compatibility{}, err
	}
	if !a.compatProbeMu.TryLock() {
		return media.Compatibility{}, errors.New("другая проверка формата уже выполняется")
	}
	defer a.compatProbeMu.Unlock()
	probe, err := media.ProbeCompatibility(ctx, source.tools, source.path, source.info.Size())
	if err != nil {
		return media.Compatibility{}, err
	}
	a.mu.RLock()
	current, err := a.compatibilitySourceLocked(user, id)
	a.mu.RUnlock()
	if err != nil || current.revision != source.revision || !os.SameFile(current.info, source.info) {
		return media.Compatibility{}, ErrCompatibilityChanged
	}
	probe.Info.Revision = source.revision
	return probe.Info, nil
}

func (a *App) GetCompatibilityJob(user UserID, id string) (CompatibilityJob, error) {
	if err := a.ensureReady(); err != nil {
		return CompatibilityJob{}, err
	}
	a.mu.RLock()
	defer a.mu.RUnlock()
	if _, err := a.db.GetVideo(string(user), id); err != nil {
		return CompatibilityJob{}, err
	}
	if state, ok := a.compatJobs[compatibilityKey(user, id)]; ok {
		return state, nil
	}
	return CompatibilityJob{VideoID: id, State: "idle"}, nil
}

func (a *App) StartCompatibility(user UserID, id, revision string) (CompatibilityJob, error) {
	if err := a.ensureReady(); err != nil {
		return CompatibilityJob{}, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	// Also reject already-authenticated HTTP requests racing with account deletion.
	users, err := a.db.CountUsers()
	if err != nil {
		return CompatibilityJob{}, storage.ErrVideoNotFound
	}
	if user != LocalUser || users > 0 {
		if _, err := a.db.GetUser(string(user)); err != nil {
			return CompatibilityJob{}, storage.ErrVideoNotFound
		}
	}
	source, err := a.compatibilitySourceLocked(user, id)
	if err != nil {
		return CompatibilityJob{}, err
	}
	if revision == "" || revision != source.revision {
		return CompatibilityJob{}, ErrCompatibilityChanged
	}
	if a.compatActive != nil && a.compatActive.user == user && a.compatActive.videoID == id {
		return a.compatJobs[compatibilityKey(user, id)], nil
	}
	if a.shuttingDown.Load() || a.compatActive != nil || a.running > 0 || len(a.queue) > 0 {
		return CompatibilityJob{}, ErrCompatibilityBusy
	}
	if !source.tools.Ffprobe.Found {
		return CompatibilityJob{}, errors.New("ffprobe не установлен")
	}
	ctx, cancel := context.WithCancel(context.Background())
	task := &compatibilityTask{user: user, videoID: id, cancel: cancel, done: make(chan struct{})}
	state := CompatibilityJob{VideoID: id, State: "running"}
	if a.compatJobs == nil {
		a.compatJobs = make(map[string]CompatibilityJob)
	}
	a.compatJobs[compatibilityKey(user, id)] = state
	a.compatActive = task
	a.workers.Add(1)
	go a.runCompatibility(ctx, task, source)
	return state, nil
}

func (a *App) CancelCompatibility(user UserID, id string) (CompatibilityJob, error) {
	if err := a.ensureReady(); err != nil {
		return CompatibilityJob{}, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if _, err := a.db.GetVideo(string(user), id); err != nil {
		return CompatibilityJob{}, err
	}
	state, ok := a.compatJobs[compatibilityKey(user, id)]
	if !ok {
		return CompatibilityJob{VideoID: id, State: "idle"}, nil
	}
	if a.compatActive != nil && a.compatActive.user == user && a.compatActive.videoID == id && state.State == "running" {
		a.compatActive.cancel()
	}
	return state, nil
}

func (a *App) cancelUserCompatibility(user UserID) {
	a.mu.Lock()
	task := a.compatActive
	if task != nil && task.user == user {
		task.cancel()
	} else {
		task = nil
	}
	a.mu.Unlock()
	if task != nil {
		<-task.done
	}
}

func (a *App) runCompatibility(ctx context.Context, task *compatibilityTask, source compatibilitySource) {
	changed, warning, err := a.prepareCompatibility(ctx, task, source)
	state := CompatibilityJob{VideoID: task.videoID, State: "done", Changed: changed, Warning: warning}
	if !changed && (ctx.Err() != nil) {
		state.State = "canceled"
	} else if err != nil {
		state.State = "error"
		state.Error = err.Error()
	}
	a.mu.Lock()
	a.compatJobs[compatibilityKey(task.user, task.videoID)] = state
	a.compatActive = nil
	a.mu.Unlock()
	task.cancel()
	if changed {
		a.publishTo(task.user, "library-changed")
	}
	close(task.done)
	a.workers.Done()
	a.schedule()
}

func (a *App) prepareCompatibility(ctx context.Context, task *compatibilityTask, source compatibilitySource) (bool, string, error) {
	// Limit simultaneous probing too; diagnostics are short and independently authenticated.
	probe, err := a.probeCompatibilityWorker(ctx, source.tools, source.path, source.info.Size())
	if err != nil {
		return false, "", err
	}
	if ctx.Err() != nil {
		return false, "", ctx.Err()
	}
	if probe.Info.Compatible {
		a.mu.RLock()
		current, err := a.compatibilitySourceLocked(task.user, task.videoID)
		a.mu.RUnlock()
		if err != nil || current.revision != source.revision || !os.SameFile(current.info, source.info) {
			return false, "", ErrCompatibilityChanged
		}
		return false, "", nil
	}
	if !probe.Info.CanConvert {
		return false, "", errors.New(probe.Info.Reason)
	}
	if !source.tools.Ffmpeg.Found {
		return false, "", errors.New("ffmpeg не установлен")
	}
	dir := filepath.Dir(source.path)
	tmp, err := os.CreateTemp(dir, ".ytgrabber-compat-*.mp4")
	if err != nil {
		return false, "", errors.New("не удалось выделить временный файл рядом с оригиналом")
	}
	tmpPath := tmp.Name()
	if err := tmp.Close(); err != nil {
		os.Remove(tmpPath)
		return false, "", errors.New("не удалось подготовить временный файл")
	}
	defer os.Remove(tmpPath)
	convertCtx, stop := context.WithTimeout(ctx, 8*time.Hour)
	defer stop()
	cmd := source.tools.Command(convertCtx, source.tools.Ffmpeg.Path, probe.CompatibilityArgs(source.path, tmpPath)...)
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		return false, "", errors.New("ffmpeg не смог подготовить совместимый файл")
	}
	info, err := os.Stat(tmpPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return false, "", errors.New("временный файл пуст или недоступен")
	}
	verified, err := a.probeCompatibilityWorker(ctx, source.tools, tmpPath, info.Size())
	if err != nil {
		return false, "", errors.New("не удалось проверить созданный MP4")
	}
	if err := probe.ValidateOutput(verified); err != nil {
		return false, "", err
	}
	if err := media.ValidateDecodedMP4(convertCtx, source.tools, tmpPath); err != nil {
		return false, "", err
	}
	if ctx.Err() != nil {
		return false, "", ctx.Err()
	}
	if err := os.Chmod(tmpPath, source.info.Mode().Perm()); err != nil {
		return false, "", errors.New("не удалось установить права нового файла")
	}
	file, err := os.OpenFile(tmpPath, os.O_RDWR, 0)
	if err != nil {
		return false, "", errors.New("не удалось открыть созданный файл для сохранения")
	}
	syncErr := file.Sync()
	closeErr := file.Close()
	if syncErr != nil || closeErr != nil {
		return false, "", errors.New("не удалось сохранить созданный файл на диске")
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	if ctx.Err() != nil {
		return false, "", ctx.Err()
	}
	current, err := a.compatibilitySourceLocked(task.user, task.videoID)
	if err != nil || current.revision != source.revision || !os.SameFile(current.info, source.info) {
		return false, "", ErrCompatibilityChanged
	}
	// A new, non-colliding name allows the old file to remain intact until the
	// database pointer changes. A crash at any moment can leave an extra file,
	// but never replaces the only good file with partial data.
	stem := strings.TrimSuffix(filepath.Base(source.path), filepath.Ext(source.path))
	for len(stem) > 120 {
		_, width := utf8.DecodeLastRuneInString(stem)
		stem = stem[:len(stem)-width]
	}
	final, err := os.CreateTemp(dir, stem+"-compatible-*.mp4")
	if err != nil {
		return false, "", errors.New("не удалось подготовить имя нового файла")
	}
	finalPath := final.Name()
	if err := final.Close(); err != nil {
		os.Remove(finalPath)
		return false, "", errors.New("не удалось подготовить новый файл")
	}
	committed := false
	defer func() {
		if !committed {
			os.Remove(finalPath)
		}
	}()
	if err := os.Rename(tmpPath, finalPath); err != nil {
		return false, "", errors.New("не удалось переместить проверенный MP4")
	}
	// The directory entry must be durable before the database can point to
	// it and the original can be removed. Linux (including Pi) supports this.
	// On systems without directory fsync, a verified replacement is allowed,
	// but no destructive cleanup is performed.
	directoryDurable := true
	dirFile, syncErr := os.Open(dir)
	if syncErr == nil {
		syncErr = dirFile.Sync()
		closeErr := dirFile.Close()
		if syncErr == nil {
			syncErr = closeErr
		}
	}
	if syncErr != nil {
		log.Printf("ytgrabber: compatibility directory sync unavailable: %v", syncErr)
		if runtime.GOOS == "linux" {
			return false, "", errors.New("не удалось подтвердить запись нового файла на диске")
		}
		directoryDurable = false
	}
	if ctx.Err() != nil || a.shuttingDown.Load() {
		return false, "", errors.New("подготовка остановлена")
	}
	revision := time.Now().UTC().Format(time.RFC3339Nano)
	if revision == source.video.DownloadedAt {
		revision = time.Now().UTC().Add(time.Nanosecond).Format(time.RFC3339Nano)
	}
	recordedFinal := filepath.Join(filepath.Dir(source.video.FilePath), filepath.Base(finalPath))
	if err := a.db.ReplaceVideoMedia(string(task.user), task.videoID, source.video.FilePath, source.video.DownloadedAt, recordedFinal, revision, verified.Info.DurationSeconds); err != nil {
		log.Printf("ytgrabber: compatibility metadata swap failed: %v", err)
		return false, "", errors.New("не удалось обновить библиотеку; оригинал сохранён")
	}
	committed = true
	if !directoryDurable {
		return true, "Совместимый MP4 готов; исходный файл сохранён, поскольку не удалось подтвердить синхронизацию каталога.", nil
	}
	// A DB path is unique for files, but thumbnail paths may be shared and local
	// directories may use aliases/hardlinks. Any uncertainty retains the original.
	referenced, checkErr := a.db.IsFileReferenced(source.video.FilePath)
	if !referenced && checkErr == nil && source.path != source.video.FilePath {
		referenced, checkErr = a.db.IsFileReferenced(source.path)
	}
	if !referenced && checkErr == nil {
		records, err := a.db.AllVideos()
		if err != nil {
			checkErr = err
		} else {
			for _, record := range records {
				for _, path := range []string{record.FilePath, record.ThumbnailPath} {
					if path == "" {
						continue
					}
					if info, err := os.Stat(path); err == nil && os.SameFile(info, source.info) {
						referenced = true
						break
					}
				}
				if referenced {
					break
				}
			}
		}
	}
	if referenced || checkErr != nil {
		return true, "Исходный файл сохранён: он может использоваться другой записью.", nil
	}
	// External edits are outside the server's synchronization contract. Never
	// delete a replacement someone placed at the old name during the commit.
	if latest, err := os.Lstat(source.path); err != nil || !os.SameFile(latest, source.info) ||
		latest.Size() != source.info.Size() || !latest.ModTime().Equal(source.info.ModTime()) {
		return true, "Совместимый MP4 готов; исходный путь изменился, файл не удалён.", nil
	}
	if err := os.Remove(source.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("ytgrabber: compatibility original cleanup failed: %v", err)
		return true, "Совместимый MP4 готов, но исходный файл удалить не удалось.", nil
	}
	return true, "", nil
}

func (a *App) probeCompatibilityWorker(ctx context.Context, set tools.Set, path string, size int64) (media.MediaProbe, error) {
	for !a.compatProbeMu.TryLock() {
		select {
		case <-ctx.Done():
			return media.MediaProbe{}, ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
	defer a.compatProbeMu.Unlock()
	return media.ProbeCompatibility(ctx, set, path, size)
}
