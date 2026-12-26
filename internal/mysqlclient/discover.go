package mysqlclient

import (
	"cmp"
	"context"
	"errors"
	"net"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"devdeck/internal/docker"
	"devdeck/internal/store"
)

// DiscoveredDBContainer 为自动扫描到的数据库容器脱敏摘要（绝不包含明文密码）。
type DiscoveredDBContainer struct {
	DBType              string `json:"dbType"`
	ContainerID         string `json:"containerId"`
	ContainerName       string `json:"containerName"`
	Image               string `json:"image"`
	State               string `json:"state"`
	SuggestedHost       string `json:"suggestedHost"`
	SuggestedPort       int    `json:"suggestedPort"`
	DetectedUser        string `json:"detectedUser"`
	HasDetectedPassword bool   `json:"hasDetectedPassword"`
	DetectedDatabase    string `json:"detectedDatabase"`
	AlreadySavedConnID  string `json:"alreadySavedConnId,omitempty"`
}

// ConnectDiscoveredOptions 为一键接入扫描容器时的可选覆盖参数。
type ConnectDiscoveredOptions struct {
	Name     string `json:"name,omitempty"`
	ReadOnly *bool  `json:"readOnly,omitempty"`
}

type detectedContainerCreds struct {
	host        string
	port        int
	user        string
	password    string
	hasPassword bool
	database    string
}

var excludedMySQLSidecarWords = []string{
	"exporter",
	"phpmyadmin",
	"adminer",
	"cloudbeaver",
	"bytebase",
	"backup",
	"dumper",
	"router",
	"proxy",
	"proxysql",
	"maxscale",
	"operator",
	"client",
}

// IsMySQLContainer 判断镜像名或端口映射是否属于 MySQL 兼容数据库服务（优先排除 exporter / phpmyadmin / proxysql / router 等旁路容器）。
func IsMySQLContainer(image string, ports []string) bool {
	img := strings.ToLower(strings.TrimSpace(image))
	repo := img
	if idx := strings.Index(repo, "@"); idx >= 0 {
		repo = repo[:idx]
	}
	if slash := strings.LastIndex(repo, "/"); slash >= 0 {
		repo = repo[slash+1:]
	}
	if colon := strings.Index(repo, ":"); colon >= 0 {
		repo = repo[:colon]
	}
	for _, kw := range excludedMySQLSidecarWords {
		if strings.Contains(repo, kw) {
			return false
		}
	}

	if strings.Contains(repo, "mysql") ||
		strings.Contains(repo, "mariadb") ||
		strings.Contains(repo, "percona-server") ||
		repo == "percona" ||
		repo == "tidb" ||
		repo == "tidb-server" {
		return true
	}

	for _, p := range ports {
		lp := strings.ToLower(strings.TrimSpace(p))
		if lp == "3306/tcp" || lp == "3306" ||
			strings.HasSuffix(lp, "->3306/tcp") ||
			strings.HasSuffix(lp, "->3306") ||
			strings.HasSuffix(lp, ":3306/tcp") ||
			strings.Contains(lp, "->3306/") {
			return true
		}
	}
	return false
}

func parseContainerEnvMap(env []string) map[string]string {
	out := make(map[string]string, len(env))
	for _, item := range env {
		k, v, ok := strings.Cut(item, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		if k != "" {
			out[k] = v
		}
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func isTruthyEnv(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func extractPublishedPort(ports []string, targetPrivatePort int) int {
	suffix := "->" + strconv.Itoa(targetPrivatePort) + "/tcp"
	fallbackPort := 0
	for _, raw := range ports {
		p := strings.TrimSpace(raw)
		if !strings.HasSuffix(strings.ToLower(p), suffix) {
			continue
		}
		left := p[:len(p)-len(suffix)]
		portStr := left
		hostPart := ""
		if colon := strings.LastIndex(left, ":"); colon >= 0 {
			hostPart = left[:colon]
			portStr = left[colon+1:]
		}
		n, err := strconv.Atoi(strings.TrimSpace(portStr))
		if err != nil || n < 1 || n > 65535 {
			continue
		}
		// Prefer IPv4 loopback / wildcard bindings first.
		if hostPart == "127.0.0.1" || hostPart == "0.0.0.0" || hostPart == "" {
			return n
		}
		if fallbackPort == 0 {
			fallbackPort = n
		}
	}
	return fallbackPort
}

func resolveContainerEndpoint(serverID string, detail docker.ContainerDetail) (string, int) {
	return resolveContainerEndpointForOS(serverID, detail, runtime.GOOS)
}

func isDockerBridgeIPv4(host string) bool {
	ip := net.ParseIP(strings.TrimSpace(host))
	if ip == nil {
		return false
	}
	v4 := ip.To4()
	return v4 != nil && v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31
}

func resolveContainerEndpointForOS(serverID string, detail docker.ContainerDetail, goos string) (string, int) {
	isHostNet := false
	bridgeIP := ""
	for _, n := range detail.Networks {
		if strings.EqualFold(strings.TrimSpace(n.Name), "host") {
			isHostNet = true
		}
		ip := strings.TrimSpace(n.IP)
		if ip != "" && bridgeIP == "" {
			bridgeIP = ip
		}
	}
	pubPort := extractPublishedPort(detail.Ports, 3306)

	// 无论本机还是远程 SSH 宿主机，只要容器已向宿主机映射 3306，优先通过 127.0.0.1:<pubPort> 直连，
	// 避免远端 iptables / firewalld 拦截宿主到 172.x Docker 网桥 IP 的直连数据包。
	if pubPort > 0 {
		return "127.0.0.1", pubPort
	}
	if isHostNet {
		return "127.0.0.1", 3306
	}
	if serverID == "" || serverID == docker.LocalServerID {
		if goos != "windows" && bridgeIP != "" {
			return bridgeIP, 3306
		}
		return "127.0.0.1", 3306
	}
	// 远端容器未对外映射端口时，退回通过 SSH 在宿主机内拨号访问容器网桥 IP:3306。
	if bridgeIP != "" {
		return bridgeIP, 3306
	}
	return "127.0.0.1", 3306
}

func extractContainerCreds(serverID string, detail docker.ContainerDetail) detectedContainerCreds {
	host, port := resolveContainerEndpoint(serverID, detail)
	env := parseContainerEnvMap(detail.Env)

	rootPw := firstNonEmpty(env["MYSQL_ROOT_PASSWORD"], env["MARIADB_ROOT_PASSWORD"])
	appUser := strings.TrimSpace(firstNonEmpty(env["MYSQL_USER"], env["MARIADB_USER"]))
	appPw := firstNonEmpty(env["MYSQL_PASSWORD"], env["MARIADB_PASSWORD"])
	allowEmptyRoot := isTruthyEnv(env["MYSQL_ALLOW_EMPTY_PASSWORD"]) ||
		isTruthyEnv(env["MARIADB_ALLOW_EMPTY_ROOT_PASSWORD"]) ||
		isTruthyEnv(env["ALLOW_EMPTY_PASSWORD"])

	var (
		user   string
		passwd string
		hasPw  bool
	)
	switch {
	case rootPw != "":
		user = "root"
		passwd = rootPw
		hasPw = true
	case appUser != "":
		user = appUser
		passwd = appPw
		hasPw = appPw != ""
	case allowEmptyRoot:
		user = "root"
		passwd = ""
		hasPw = false
	default:
		user = "root"
		passwd = appPw
		hasPw = appPw != ""
	}

	dbName := strings.TrimSpace(firstNonEmpty(env["MYSQL_DATABASE"], env["MARIADB_DATABASE"]))
	return detectedContainerCreds{
		host:        host,
		port:        port,
		user:        user,
		password:    passwd,
		hasPassword: hasPw,
		database:    dbName,
	}
}

func matchSavedConnForContainer(saved []store.DBConnView, detail docker.ContainerDetail, host string, port int) string {
	for _, c := range saved {
		if store.NormalizeDBType(c.Type) != store.DBTypeMySQL {
			continue
		}
		cid := strings.TrimSpace(c.ContainerID)
		if cid == "" {
			continue
		}
		if cid == detail.ID || (detail.ShortID != "" && cid == detail.ShortID) ||
			(len(cid) >= 12 && strings.HasPrefix(detail.ID, cid)) {
			return c.ID
		}
	}
	for _, c := range saved {
		if store.NormalizeDBType(c.Type) != store.DBTypeMySQL {
			continue
		}
		if c.ContainerName != "" && strings.EqualFold(c.ContainerName, detail.Name) &&
			strings.EqualFold(c.Host, host) && c.Port == port {
			return c.ID
		}
	}
	return ""
}

// DiscoverContainers 扫描 serverID 上的 MySQL 容器并返回脱敏的建议连接参数。
func (pm *PoolManager) DiscoverContainers(ctx context.Context, serverID string) ([]DiscoveredDBContainer, error) {
	if pm.mgr == nil {
		return nil, errors.New("Docker 连接管理器未初始化")
	}
	client, err := pm.mgr.GetClient(ctx, serverID)
	if err != nil {
		return nil, err
	}
	containers, err := client.ListContainers(ctx, true)
	if err != nil {
		pm.mgr.InvalidateClientIfBroken(serverID, client, err)
		return nil, err
	}

	var saved []store.DBConnView
	if pm.store != nil {
		saved = pm.store.ListDBConns(serverID)
	}

	out := make([]DiscoveredDBContainer, 0)
	for _, item := range containers {
		if !IsMySQLContainer(item.Image, item.Ports) {
			continue
		}
		detail, err := client.InspectContainer(ctx, item.ID)
		if err != nil {
			if docker.IsNotFound(err) {
				continue
			}
			pm.mgr.InvalidateClientIfBroken(serverID, client, err)
			return nil, err
		}
		creds := extractContainerCreds(serverID, detail)
		img := detail.Image
		if img == "" {
			img = item.Image
		}
		state := detail.State
		if state == "" {
			state = item.State
		}
		alreadySavedID := matchSavedConnForContainer(saved, detail, creds.host, creds.port)
		if alreadySavedID != "" && pm.store != nil && creds.host == "127.0.0.1" {
			// 自动修复旧版本写入的不可达 Docker 网桥 IP（172.16-31.x.x）到宿主机已映射回环端口。
			if existingCfg, gErr := pm.store.GetDBConn(serverID, alreadySavedID); gErr == nil && isDockerBridgeIPv4(existingCfg.Host) {
				ro := existingCfg.ReadOnly
				if _, uErr := pm.store.UpdateDBConn(serverID, alreadySavedID, store.DBConnInput{
					Name:            existingCfg.Name,
					Type:            store.DBTypeMySQL,
					Host:            creds.host,
					Port:            creds.port,
					User:            existingCfg.User,
					DefaultDatabase: existingCfg.DefaultDatabase,
					Charset:         existingCfg.Charset,
					TLSMode:         existingCfg.TLSMode,
					ReadOnly:        &ro,
					ContainerID:     existingCfg.ContainerID,
					ContainerName:   existingCfg.ContainerName,
				}); uErr == nil {
					pm.InvalidateConn(serverID, alreadySavedID)
				}
			}
		}
		out = append(out, DiscoveredDBContainer{
			DBType:              store.DBTypeMySQL,
			ContainerID:         detail.ID,
			ContainerName:       detail.Name,
			Image:               img,
			State:               state,
			SuggestedHost:       creds.host,
			SuggestedPort:       creds.port,
			DetectedUser:        creds.user,
			HasDetectedPassword: creds.hasPassword,
			DetectedDatabase:    creds.database,
			AlreadySavedConnID:  alreadySavedID,
		})
	}

	slices.SortStableFunc(out, func(a, b DiscoveredDBContainer) int {
		aRun := strings.EqualFold(a.State, "running")
		bRun := strings.EqualFold(b.State, "running")
		if aRun != bRun {
			if aRun {
				return -1
			}
			return 1
		}
		return cmp.Compare(strings.ToLower(a.ContainerName), strings.ToLower(b.ContainerName))
	})
	return out, nil
}

// ConnectDiscoveredContainer 在服务端提取容器环境变量凭据并加密写入 store，全程不向前端暴露明文密码。
func (pm *PoolManager) ConnectDiscoveredContainer(
	ctx context.Context,
	serverID, containerID string,
	opts ConnectDiscoveredOptions,
) (store.DBConnView, error) {
	if pm.mgr == nil || pm.store == nil {
		return store.DBConnView{}, errors.New("服务未初始化")
	}
	cid := strings.TrimSpace(containerID)
	if cid == "" {
		return store.DBConnView{}, &BadInputError{Message: "容器 ID 不能为空"}
	}
	client, err := pm.mgr.GetClient(ctx, serverID)
	if err != nil {
		return store.DBConnView{}, err
	}
	detail, err := client.InspectContainer(ctx, cid)
	if err != nil {
		if docker.IsNotFound(err) {
			return store.DBConnView{}, &NotFoundError{Message: "目标容器不存在"}
		}
		pm.mgr.InvalidateClientIfBroken(serverID, client, err)
		return store.DBConnView{}, err
	}

	creds := extractContainerCreds(serverID, detail)
	saved := pm.store.ListDBConns(serverID)
	if existingID := matchSavedConnForContainer(saved, detail, creds.host, creds.port); existingID != "" && strings.TrimSpace(opts.Name) == "" {
		// Refresh endpoint in case container bridge IP changed after restart, and apply readOnly override if passed.
		existingCfg, err := pm.store.GetDBConn(serverID, existingID)
		if err == nil {
			ro := existingCfg.ReadOnly
			if opts.ReadOnly != nil {
				ro = *opts.ReadOnly
			}
			pw := ""
			if existingCfg.Password == "" && creds.password != "" {
				pw = creds.password
			}
			updated, uErr := pm.store.UpdateDBConn(serverID, existingID, store.DBConnInput{
				Name:            existingCfg.Name,
				Type:            store.DBTypeMySQL,
				Host:            creds.host,
				Port:            creds.port,
				User:            existingCfg.User,
				Password:        pw,
				DefaultDatabase: firstNonEmpty(existingCfg.DefaultDatabase, creds.database),
				Charset:         existingCfg.Charset,
				TLSMode:         existingCfg.TLSMode,
				ReadOnly:        &ro,
				ContainerID:     detail.ID,
				ContainerName:   detail.Name,
			})
			if uErr == nil {
				pm.InvalidateConn(serverID, existingID)
				return updated, nil
			}
		}
	}

	name := strings.TrimSpace(opts.Name)
	if name == "" {
		name = detail.Name
		if name == "" {
			name = detail.ShortID
		}
	}
	readOnly := true
	if opts.ReadOnly != nil {
		readOnly = *opts.ReadOnly
	}

	return pm.store.CreateDBConn(serverID, store.DBConnInput{
		Name:            name,
		Type:            store.DBTypeMySQL,
		Host:            creds.host,
		Port:            creds.port,
		User:            creds.user,
		Password:        creds.password,
		DefaultDatabase: creds.database,
		Charset:         "utf8mb4",
		TLSMode:         store.DBTLSDisabled,
		ReadOnly:        &readOnly,
		ContainerID:     detail.ID,
		ContainerName:   detail.Name,
	})
}
