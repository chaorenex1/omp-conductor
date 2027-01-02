// Included by winfsp.cpp in its private namespace.
constexpr char elevationFailed[] = "WINFSP_ELEVATION_FAILED";
constexpr char mountPathFailed[] = "WINFSP_MOUNT_PATH";
constexpr DWORD tempAccess = FILE_ADD_SUBDIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
constexpr std::wstring_view dosPrefix = L"\\\\?\\";

void requireWin(bool ok, const char* code, const char* message) {
    if (!ok) throw Failure(code, message);
}

void winFailure(const char* code, const char* action, DWORD error = GetLastError()) {
    throw Failure(code, std::string(action) + " (Win32 " + std::to_string(error) + ").");
}

template<class T> T ntdll(const char* name) {
    const auto address = GetProcAddress(GetModuleHandleW(L"ntdll.dll"), name);
    requireWin(address != nullptr, elevationFailed, "Windows cannot validate the workspace mount path.");
#pragma warning(suppress: 4191)
    return reinterpret_cast<T>(address);
}

bool isElevated(HANDLE token) {
    TOKEN_ELEVATION elevated{};
    DWORD size;
    if (!GetTokenInformation(token, TokenElevation, &elevated, sizeof elevated, &size))
        winFailure("WINFSP_SECURITY", "Cannot read provider elevation state");
    return elevated.TokenIsElevated != 0;
}

bool drivePath(std::wstring_view path) {
    if (path.size() < 3 || !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) ||
        path[1] != L':' || path[2] != L'\\' || path.find_first_of(L"/:\"<>|?*", 3) != path.npos) return false;
    for (size_t begin = 3, end; begin < path.size(); begin = end + 1) {
        end = std::min(path.find(L'\\', begin), path.size());
        const auto part = path.substr(begin, end - begin);
        if (part.empty() || part.back() == L'.' || part.back() == L' ' ||
            std::any_of(part.begin(), part.end(), [](wchar_t c) { return c < 32; })) return false;
        auto base = part.substr(0, part.find(L'.'));
        while (!base.empty() && base.back() == L' ') base.remove_suffix(1);
        const auto stem = base.substr(0, 3);
        if (same(base, L"CON") || same(base, L"CONIN$") || same(base, L"CONOUT$") ||
            same(base, L"PRN") || same(base, L"AUX") || same(base, L"NUL") ||
            (base.size() == 4 && (same(stem, L"COM") || same(stem, L"LPT")) &&
                ((base.back() >= L'0' && base.back() <= L'9') || std::wstring_view(L"¹²³").find(base.back()) != base.npos)))
            return false;
    }
    return true;
}

std::wstring dosPath(HANDLE file, const char* code = "WINFSP_REALPATH") {
    wchar_t name[1024];
    const auto length = GetFinalPathNameByHandleW(file, name, ARRAYSIZE(name), VOLUME_NAME_DOS | FILE_NAME_NORMALIZED);
    if (!length || length >= ARRAYSIZE(name)) winFailure(code, "Cannot resolve a local DOS path for the workspace");
    std::wstring_view path(name, length);
    requireWin(path.substr(0, dosPrefix.size()) == dosPrefix, code, "Workspace path is not a local DOS path.");
    path.remove_prefix(dosPrefix.size());
    if (path.size() > 3 && path.back() == L'\\') path.remove_suffix(1);
    requireWin(drivePath(path), code, "Workspace path is not an ordinary drive-qualified path.");
    return std::wstring(path);
}

std::wstring mountPath(const std::wstring& temp, const std::wstring& nonce) {
    const auto path = temp + L"\\omp-workspace-" + nonce;
    requireWin(temp.size() > 3 && path.size() < MAX_PATH, mountPathFailed,
        "Set TEMP to a real local NTFS directory with room for the private WinFsp mount name.");
    return path;
}

WinHandle openMountTemp(const std::filesystem::path& temp) {
    WinHandle handle{CreateFileW(temp.c_str(), tempAccess, FILE_SHARE_READ | FILE_SHARE_WRITE,
        nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr)};
    if (!handle) winFailure(mountPathFailed, "Provider cannot create a private mount directory under TEMP");
    return handle;
}

FILE_ID_INFO fileIdentity(HANDLE handle) {
    FILE_ID_INFO id{};
    if (!GetFileInformationByHandleEx(handle, FileIdInfo, &id, sizeof id))
        winFailure(mountPathFailed, "Cannot verify a pinned local file identity");
    return id;
}

bool sameFile(HANDLE left, HANDLE right) {
    const auto a = fileIdentity(left), b = fileIdentity(right);
    return a.VolumeSerialNumber == b.VolumeSerialNumber && !std::memcmp(&a.FileId, &b.FileId, sizeof a.FileId);
}

void checkDirectory(HANDLE handle) {
    FILE_ATTRIBUTE_TAG_INFO info{};
    requireWin(GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &info, sizeof info) &&
        (info.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) == FILE_ATTRIBUTE_DIRECTORY,
        mountPathFailed, "A workspace path ancestor is not a real directory.");
}

WinHandle relativeDirectory(HANDLE parent, std::wstring_view name, PSECURITY_DESCRIPTOR security = nullptr) {
    const auto bytes = static_cast<USHORT>(name.size() * sizeof(wchar_t));
    UNICODE_STRING relative{bytes, bytes, const_cast<PWSTR>(name.data())};
    OBJECT_ATTRIBUTES attributes{};
    InitializeObjectAttributes(&attributes, &relative, OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE, parent, security);
    IO_STATUS_BLOCK io{};
    HANDLE raw;
    check(ntdll<decltype(&NtCreateFile)>("NtCreateFile")(&raw, SYNCHRONIZE | (security ? DELETE : FILE_READ_ATTRIBUTES),
        &attributes, &io, nullptr, FILE_ATTRIBUTE_DIRECTORY, FILE_SHARE_READ | FILE_SHARE_WRITE,
        security ? FILE_CREATE : FILE_OPEN, FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT |
        (security ? FILE_DELETE_ON_CLOSE : FILE_OPEN_REPARSE_POINT), nullptr, 0),
        mountPathFailed, security ? "Cannot guard the mount's TEMP directory" : "Cannot pin a workspace path ancestor");
    return WinHandle{raw};
}

std::vector<WinHandle> pinDirectories(const std::wstring& path) {
    const auto rootName = path.substr(0, 3);
    requireWin(GetDriveTypeW(rootName.c_str()) == DRIVE_FIXED, mountPathFailed, "Workspace requires a fixed local disk.");
    const auto openRoot = [](const std::wstring& name) {
        return WinHandle{CreateFileW(name.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
            OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
    };
    auto root = openRoot(std::wstring(dosPrefix) + rootName);
    const auto global = openRoot(L"\\\\?\\GLOBALROOT\\GLOBAL??\\" + rootName);
    wchar_t fsName[16];
    requireWin(root && global && sameFile(root.handle, global.handle) &&
        GetVolumeInformationByHandleW(root.handle, nullptr, 0, nullptr, nullptr, nullptr, fsName, ARRAYSIZE(fsName)) &&
        same(fsName, L"NTFS"), mountPathFailed, "Workspace requires a physical NTFS drive, not a substituted drive.");
    checkDirectory(root.handle);
    std::vector<WinHandle> pins;
    pins.push_back(std::move(root));
    const std::wstring_view full(path);
    for (size_t begin = 3, end; begin < path.size(); begin = end + 1) {
        end = std::min(path.find(L'\\', begin), path.size());
        auto pin = relativeDirectory(pins.back().handle, full.substr(begin, end - begin));
        checkDirectory(pin.handle);
        pins.push_back(std::move(pin));
    }
    return pins;
}

struct PinnedTemp {
    std::wstring path;
    std::vector<WinHandle> ancestors;
    WinHandle guard;

    PinnedTemp(HANDLE temp, const std::wstring& nonce, PSECURITY_DESCRIPTOR security)
        : path(dosPath(temp, mountPathFailed)), ancestors(pinDirectories(path)) {
        requireWin(sameFile(temp, ancestors.back().handle), mountPathFailed, "The provider's TEMP directory was replaced.");
        // NTFS does not allow a name-surrogate reparse point on a nonempty directory.
        // Keep TEMP nonempty until after WinFsp has finished using its pathname.
        guard = relativeDirectory(temp, L".omp-workspace-" + nonce, security);
        checkDirectory(temp);
        requireWin(same(dosPath(temp, mountPathFailed), path), mountPathFailed, "The mount's TEMP directory changed.");
    }
};

uint64_t creationTime(HANDLE process) {
    FILETIME created, exited, kernel, user;
    if (!GetProcessTimes(process, &created, &exited, &kernel, &user))
        winFailure(elevationFailed, "Cannot verify the provider process creation time");
    return (uint64_t(created.dwHighDateTime) << 32) | created.dwLowDateTime;
}

uint64_t numberArgument(std::string_view text) {
    uint64_t value = 0;
    const auto result = std::from_chars(text.data(), text.data() + text.size(), value);
    requireWin(result.ec == std::errc{} && result.ptr == text.data() + text.size() && value, elevationFailed,
        "Invalid Windows workspace launch argument.");
    return value;
}

WinHandle controlPipe(HANDLE owner, DWORD pid, const char* argument) {
    const auto handle = numberArgument(argument);
    HANDLE raw;
    if (handle > MAXDWORD || (handle & 3) ||
        !DuplicateHandle(owner, reinterpret_cast<HANDLE>(handle), GetCurrentProcess(), &raw, 0, FALSE, DUPLICATE_SAME_ACCESS))
        winFailure("WORKSPACE_PIPE_DUPLICATE", "Cannot receive the workspace control pipe");
    WinHandle pipe{raw};
    ULONG server = 0, client = 0;
    requireWin(GetFileType(raw) == FILE_TYPE_PIPE && GetNamedPipeServerProcessId(raw, &server) && server == pid &&
        GetNamedPipeClientProcessId(raw, &client) && client == pid, "WORKSPACE_PIPE_OWNER",
        "Workspace control pipe does not belong to the launching host.");
    return pipe;
}

void attachHost(char** argv) {
    const auto pid = numberArgument(argv[2]);
    const auto token = processToken(GetCurrentProcess());
    requireWin(pid <= MAXDWORD && isElevated(token.handle), elevationFailed, "Workspace elevation is required.");
    const auto id = static_cast<DWORD>(pid);
    WinHandle host{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_DUP_HANDLE | SYNCHRONIZE, FALSE, id)};
    DWORD hostSession, session;
    requireWin(host && creationTime(host.handle) == numberArgument(argv[3]) && WaitForSingleObject(host.handle, 0) == WAIT_TIMEOUT &&
        ProcessIdToSessionId(id, &hostSession) && ProcessIdToSessionId(GetCurrentProcessId(), &session) && session == hostSession,
        "WORKSPACE_OWNER", "Workspace host exited or changed identity.");
    const auto sourceToken = processToken(host.handle, TOKEN_DUPLICATE | TOKEN_QUERY);
    requireWin(!isElevated(sourceToken.handle), "WORKSPACE_LIMITED_TOKEN", "Launch Conductor from a standard user terminal.");
    const auto hostUser = tokenUser(sourceToken.handle), user = tokenUser(token.handle);
    requireWin(EqualSid(reinterpret_cast<const TOKEN_USER*>(hostUser.data())->User.Sid,
        reinterpret_cast<const TOKEN_USER*>(user.data())->User.Sid), "WORKSPACE_USER",
        "Approve workspace elevation as the same Windows user.");

    // TokenLinkedToken can be identification-only. Use the authenticated
    // caller's actual standard token for both file I/O and child creation.
    HANDLE primary;
    if (!DuplicateTokenEx(sourceToken.handle, MAXIMUM_ALLOWED, nullptr, SecurityImpersonation, TokenPrimary, &primary))
        winFailure("WORKSPACE_USER_TOKEN", "Cannot duplicate the host's standard Windows user token");
    WinHandle limited{primary};
    auto input = controlPipe(host.handle, id, argv[4]);
    auto output = controlPipe(host.handle, id, argv[5]);
    requireWin(SetStdHandle(STD_INPUT_HANDLE, input.handle) && SetStdHandle(STD_OUTPUT_HANDLE, output.handle),
        "WORKSPACE_STDIO", "Cannot attach workspace control streams.");
    workspace::windows::userToken = std::exchange(limited.handle, INVALID_HANDLE_VALUE);
    workspace::windows::useUserToken();
    // These three handles live until process exit. The host releases its copies
    // only after this acknowledgement, before sending any project information.
    const DWORD self = GetCurrentProcessId();
    DWORD sent;
    requireWin(WriteFile(output.handle, &self, sizeof self, &sent, nullptr) && sent == sizeof self,
        "WORKSPACE_ACK", "Workspace host disconnected during elevation.");
    input.handle = output.handle = INVALID_HANDLE_VALUE;
}
