package workflow

import (
	"regexp"
	"slices"
	"strings"

	"devdeck/internal/docker"
	"devdeck/internal/gitops"
	"devdeck/internal/logclean"
)

var (
	runtimeHexSHARE = regexp.MustCompile(`^[0-9a-fA-F]{7,40}$`)
	hexAlphaRE      = regexp.MustCompile(`[a-fA-F]`)
)

var revisionLabelKeys = []string{
	"org.opencontainers.image.revision",
	"org.label-schema.vcs-ref",
	"git.commit.id.full",
	"git.commit.id",
	"git.commit",
	"vcs-ref",
	"vcs.revision",
	"com.git.sha",
	"commit_sha",
	"app.commit",
	"build.commit",
}

var revisionEnvKeys = []string{
	"GIT_COMMIT",
	"GIT_SHA",
	"COMMIT_SHA",
	"BUILD_COMMIT",
	"SOURCE_COMMIT",
	"CI_COMMIT_SHA",
	"GITHUB_SHA",
	"REVISION",
	"APP_COMMIT",
	"VCS_REF",
}

var primaryEnvProfileKeys = []string{
	"SPRING_PROFILES_ACTIVE",
	"APP_ENV",
	"DEPLOY_ENV",
	"ENVIRONMENT",
	"ENV",
	"PROFILE",
	"GO_ENV",
	"ASPNETCORE_ENVIRONMENT",
	"RAILS_ENV",
}

func isValidCandidateSHA(raw string, requireHexLetter bool) bool {
	s := strings.TrimSpace(raw)
	if !runtimeHexSHARE.MatchString(s) || strings.Trim(s, "0") == "" {
		return false
	}
	if requireHexLetter && len(s) < 40 && !hexAlphaRE.MatchString(s) {
		return false
	}
	return true
}

func extractImageTag(imageRef string) string {
	s := strings.TrimSpace(imageRef)
	if at := strings.IndexByte(s, '@'); at >= 0 {
		s = s[:at]
	}
	lastSlash := strings.LastIndexByte(s, '/')
	lastColon := strings.LastIndexByte(s, ':')
	if lastColon > lastSlash {
		return s[lastColon+1:]
	}
	return ""
}

func lookupMapFold(m map[string]string, target string) string {
	for k, v := range m {
		if strings.EqualFold(strings.TrimSpace(k), target) {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// extractRuntimeHint 从容器与镜像的只读元数据中提取候选 Commit SHA、环境层级及镜像构建时间。
func extractRuntimeHint(detail docker.ContainerDetail, imgMeta *docker.ImageInspectMeta) gitops.RuntimeHint {
	hint := gitops.RuntimeHint{
		ContainerName: detail.Name,
		Image:         detail.Image,
		CreatedAt:     detail.Created,
	}
	if imgMeta != nil && strings.TrimSpace(imgMeta.Created) != "" {
		hint.CreatedAt = strings.TrimSpace(imgMeta.Created)
	}

	addCandidate := func(raw string, requireHexLetter bool) {
		s := strings.TrimSpace(raw)
		if !isValidCandidateSHA(s, requireHexLetter) {
			return
		}
		if !slices.Contains(hint.CandidateSHAs, s) {
			hint.CandidateSHAs = append(hint.CandidateSHAs, s)
		}
	}

	for _, key := range revisionLabelKeys {
		if v := lookupMapFold(detail.Labels, key); v != "" {
			addCandidate(v, false)
		}
		if imgMeta != nil {
			if v := lookupMapFold(imgMeta.Labels, key); v != "" {
				addCandidate(v, false)
			}
		}
	}

	envMap := make(map[string]string, len(detail.Env))
	for _, raw := range detail.Env {
		k, v, ok := strings.Cut(raw, "=")
		if !ok {
			continue
		}
		envMap[strings.ToUpper(strings.TrimSpace(k))] = strings.TrimSpace(v)
	}
	for _, key := range revisionEnvKeys {
		if v, ok := envMap[key]; ok && v != "" {
			addCandidate(v, false)
		}
	}

	tag := extractImageTag(detail.Image)
	if tag != "" {
		for _, tok := range strings.FieldsFunc(tag, func(r rune) bool {
			return r == '-' || r == '_' || r == '.' || r == '+'
		}) {
			if strings.HasPrefix(tok, "g") && len(tok) >= 8 && isValidCandidateSHA(tok[1:], true) {
				addCandidate(tok[1:], true)
				continue
			}
			addCandidate(tok, true)
		}
	}

	// 识别运行环境层级：显式业务环境参数优先，其次容器命名，再其次镜像 Tag。
	for _, key := range primaryEnvProfileKeys {
		val := envMap[key]
		if val == "" {
			continue
		}
		cleanVal := logclean.TruncateRunes(logclean.Redact(val), 32)
		tier := gitops.ClassifyEnvTier(val)
		if tier != "" {
			hint.RuntimeEnv = cleanVal
			hint.RuntimeEnvTier = tier
			hint.EnvSource = key + "=" + cleanVal
			break
		}
		if hint.RuntimeEnv == "" {
			hint.RuntimeEnv = cleanVal
			hint.EnvSource = key + "=" + cleanVal
		}
	}

	if hint.RuntimeEnvTier == "" {
		if tier := gitops.ClassifyEnvTier(detail.Name); tier != "" {
			hint.RuntimeEnvTier = tier
			if hint.RuntimeEnv == "" {
				hint.RuntimeEnv = tier
			}
			hint.EnvSource = "容器名 " + detail.Name
		}
	}
	if hint.RuntimeEnvTier == "" && tag != "" {
		if tier := gitops.ClassifyEnvTier(tag); tier != "" {
			hint.RuntimeEnvTier = tier
			if hint.RuntimeEnv == "" {
				hint.RuntimeEnv = tier
			}
			hint.EnvSource = "镜像标签 " + tag
		}
	}
	if hint.RuntimeEnvTier == "" {
		if nodeEnv := envMap["NODE_ENV"]; nodeEnv != "" && !strings.EqualFold(nodeEnv, "production") {
			if tier := gitops.ClassifyEnvTier(nodeEnv); tier != "" {
				hint.RuntimeEnvTier = tier
				hint.RuntimeEnv = nodeEnv
				hint.EnvSource = "NODE_ENV=" + nodeEnv
			}
		}
	}

	return hint
}
