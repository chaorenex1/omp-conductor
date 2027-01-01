// Included by winfsp.cpp in its private namespace.
constexpr char elevationFailed[] = "WINFSP_ELEVATION_FAILED";
constexpr char mountPathFailed[] = "WINFSP_MOUNT_PATH";
constexpr DWORD helperStartupMs = 20000;
constexpr DWORD helperCleanupMs = 6000;
constexpr int helperRejected = 2, helperOwnerLeft = 3, helperExpired = 4, helperBadTemp = 5, helperMountFailed = 6;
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
    requireWin(address != nullptr, elevationFailed, "Windows cannot validate the Mount Manager helper capabilities.");
#pragma warning(suppress: 4191)
    return reinterpret_cast<T>(address);
}

bool isElevated(HANDLE process) {
    const auto token = processToken(process);
    TOKEN_ELEVATION elevated{};
    DWORD size;
    if (!GetTokenInformation(token.handle, TokenElevation, &elevated, sizeof elevated, &size))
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

std::wstring processImage(HANDLE process) {
    wchar_t path[1024];
    DWORD length = ARRAYSIZE(path);
    if (!QueryFullProcessImageNameW(process, PROCESS_NAME_NATIVE, path, &length))
        winFailure(elevationFailed, "Cannot verify the provider process image");
    return std::wstring(path, length);
}

WinHandle pinImage(const std::wstring& path) {
    WinHandle file{CreateFileW(path.c_str(), FILE_EXECUTE | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ,
        nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
    if (!file) winFailure(elevationFailed, "Cannot pin the provider image for elevation");
    return file;
}

void verifyMappedImage(HANDLE process, HANDLE image) {
    // ProcessImageFileMapping compares the supplied file to the kernel's image section.
    constexpr auto imageMapping = static_cast<PROCESSINFOCLASS>(44);
    check(ntdll<decltype(&NtQueryInformationProcess)>("NtQueryInformationProcess")(process, imageMapping,
        &image, sizeof image, nullptr), elevationFailed, "The process is not running the pinned provider executable");
}

void verifyOwner(HANDLE owner, DWORD pid, uint64_t created) {
    requireWin(GetProcessId(owner) == pid && creationTime(owner) == created && !isElevated(owner), elevationFailed,
        "Mount Manager helper owner is not the original unelevated provider process.");
    DWORD ownerSession, helperSession;
    requireWin(ProcessIdToSessionId(pid, &ownerSession) && ProcessIdToSessionId(GetCurrentProcessId(), &helperSession) &&
        ownerSession == helperSession, elevationFailed, "Mount Manager helper owner is in a different Windows session.");
    const auto ownerToken = processToken(owner), helperToken = processToken(GetCurrentProcess());
    const auto ownerUser = tokenUser(ownerToken.handle), helperUser = tokenUser(helperToken.handle);
    requireWin(EqualSid(reinterpret_cast<const TOKEN_USER*>(ownerUser.data())->User.Sid,
        reinterpret_cast<const TOKEN_USER*>(helperUser.data())->User.Sid), elevationFailed,
        "Mount Manager helper elevation must use the same Windows user.");
    const auto image = pinImage(L"\\\\?\\GLOBALROOT" + processImage(GetCurrentProcess()));
    verifyMappedImage(GetCurrentProcess(), image.handle);
    verifyMappedImage(owner, image.handle);
}

WinHandle duplicateCapability(HANDLE owner, HANDLE source, ACCESS_MASK required) {
    HANDLE raw;
    if (!DuplicateHandle(owner, source, GetCurrentProcess(), &raw, 0, FALSE, DUPLICATE_SAME_ACCESS))
        winFailure(elevationFailed, "Cannot receive a provider mount capability");
    WinHandle original{raw};
    PUBLIC_OBJECT_BASIC_INFORMATION info{};
    check(ntdll<decltype(&NtQueryObject)>("NtQueryObject")(original.handle, ObjectBasicInformation, &info, sizeof info, nullptr),
        elevationFailed, "Cannot check the original mount capability's granted access");
    requireWin((info.GrantedAccess & required) == required, elevationFailed, "Provider mount capability lacks the required access.");
    if (!DuplicateHandle(GetCurrentProcess(), original.handle, GetCurrentProcess(), &raw, required, FALSE, 0))
        winFailure(elevationFailed, "Cannot restrict a provider mount capability");
    return WinHandle{raw};
}

bool sameHandle(HANDLE left, HANDLE right) {
    using Compare = BOOL (WINAPI*)(HANDLE, HANDLE);
    const auto address = GetProcAddress(GetModuleHandleW(L"kernelbase.dll"), "CompareObjectHandles");
    requireWin(address != nullptr, elevationFailed, "Windows cannot compare Mount Manager handshake capabilities.");
#pragma warning(suppress: 4191)
    return reinterpret_cast<Compare>(address)(left, right) != FALSE;
}

void requireEvent(HANDLE event) {
    alignas(PUBLIC_OBJECT_TYPE_INFORMATION) std::byte bytes[512];
    check(ntdll<decltype(&NtQueryObject)>("NtQueryObject")(event, ObjectTypeInformation, bytes, sizeof bytes, nullptr),
        elevationFailed, "Cannot verify Mount Manager handshake events");
    const auto& name = reinterpret_cast<const PUBLIC_OBJECT_TYPE_INFORMATION*>(bytes)->TypeName;
    requireWin(std::wstring_view(name.Buffer, name.Length / sizeof(wchar_t)) == L"Event", elevationFailed,
        "Mount Manager handshake capability is not an event.");
}

using WinFspVolumeName = std::array<wchar_t, FSP_FSCTL_VOLUME_NAME_SIZEMAX / sizeof(wchar_t)>;

WinFspVolumeName volumeName(HANDLE volume) {
    alignas(UNICODE_STRING) std::byte nameInfo[2048];
    const auto query = ntdll<decltype(&NtQueryObject)>("NtQueryObject");
    check(query(volume, static_cast<OBJECT_INFORMATION_CLASS>(1), nameInfo, sizeof nameInfo, nullptr),
        elevationFailed, "Cannot verify the WinFsp control device handle");
    const auto& object = *reinterpret_cast<const UNICODE_STRING*>(nameInfo);
    const std::wstring_view name(object.Buffer, object.Length / sizeof(wchar_t));
    std::wstring diskDevice = L"\\Device\\" FSP_FSCTL_DISK_DEVICE_NAME;
    const auto ident = api().symbol<decltype(&FspSxsIdent)>("FspSxsIdent")();
    if (*ident) diskDevice += std::wstring(L"+") + ident;
    requireWin(name == diskDevice || (name.substr(0, diskDevice.size()) == diskDevice &&
            name.substr(diskDevice.size(), 14) == L"\\VolumeParams="), elevationFailed,
        "Mount Manager requires a handle on the installed WinFsp disk control device.");
    WinFspVolumeName result{};
    DWORD bytes = 0;
    if (!DeviceIoControl(volume, FSP_FSCTL_VOLUME_NAME, nullptr, 0, result.data(), sizeof result, &bytes, nullptr))
        winFailure(elevationFailed, "Cannot obtain the kernel-issued WinFsp volume name");
    constexpr std::wstring_view prefix = L"\\Device\\Volume{";
    constexpr size_t length = prefix.size() + 36 + 1;
    requireWin(bytes == (length + 1) * sizeof(wchar_t) && result[length] == L'\0' && result[length - 1] == L'}' &&
        std::wstring_view(result.data(), prefix.size()) == prefix, elevationFailed, "WinFsp did not return a local disk volume name.");
    for (size_t i = 0; i != 36; ++i) {
        const auto c = result[prefix.size() + i];
        const bool dash = i == 8 || i == 13 || i == 18 || i == 23;
        requireWin(dash ? c == L'-' : (c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f') || (c >= L'A' && c <= L'F'),
            elevationFailed, "WinFsp returned an invalid disk volume name.");
    }
    return result;
}

WinHandle handshakeEvent() {
    WinHandle result{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    if (!result) winFailure(elevationFailed, "Cannot create the Mount Manager handshake event");
    return result;
}

struct CleanupWatch {
    WinHandle done{handshakeEvent()};
    std::thread thread;

    CleanupWatch(HANDLE owner, HANDLE stop, HANDLE ready) : thread([=, complete = done.handle] {
        HANDLE events[] = {complete, owner, stop, ready};
        auto result = WaitForMultipleObjects(ARRAYSIZE(events), events, FALSE, helperStartupMs);
        if (result == WAIT_OBJECT_0 + 3) result = WaitForMultipleObjects(3, events, FALSE, INFINITE);
        if (result == WAIT_OBJECT_0) return;
        if (WaitForSingleObject(complete, helperCleanupMs) != WAIT_OBJECT_0)
            TerminateProcess(GetCurrentProcess(), helperExpired);
    }) {}
    ~CleanupWatch() {
        SetEvent(done.handle);
        thread.join();
    }
};

uint64_t numberArgument(std::string_view text) {
    uint64_t value = 0;
    const auto result = std::from_chars(text.data(), text.data() + text.size(), value);
    requireWin(result.ec == std::errc{} && result.ptr == text.data() + text.size() && value, elevationFailed,
        "Invalid numeric Mount Manager helper argument.");
    return value;
}

int mountManagerChild(int argc, char** argv) {
    if (argc != 10 || !isElevated(GetCurrentProcess())) return helperRejected;
    const auto pid = numberArgument(argv[2]);
    const auto created = numberArgument(argv[3]);
    const std::string_view nonce(argv[9]);
    if (pid > MAXDWORD || nonce.size() != 32 || nonce.find_first_not_of("0123456789abcdef") != nonce.npos) return helperRejected;
    WinHandle source{OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_DUP_HANDLE | SYNCHRONIZE, FALSE, static_cast<DWORD>(pid))};
    if (!source || WaitForSingleObject(source.handle, 0) != WAIT_TIMEOUT) return helperOwnerLeft;
    verifyOwner(source.handle, static_cast<DWORD>(pid), created);
    const auto receive = [&](int i, DWORD access) {
        const auto handle = numberArgument(argv[i]);
        requireWin(handle < MAXDWORD && !(handle & 3), elevationFailed, "Invalid provider mount capability handle.");
        return duplicateCapability(source.handle, reinterpret_cast<HANDLE>(handle), access);
    };
    const auto ready = receive(6, EVENT_MODIFY_STATE | SYNCHRONIZE), stop = receive(7, SYNCHRONIZE);
    const auto authorized = receive(8, SYNCHRONIZE);
    requireEvent(ready.handle);
    requireEvent(stop.handle);
    requireEvent(authorized.handle);
    if (sameHandle(ready.handle, stop.handle) || sameHandle(ready.handle, authorized.handle) ||
        sameHandle(stop.handle, authorized.handle) || WaitForSingleObject(ready.handle, 0) != WAIT_TIMEOUT) return helperRejected;
    const auto owner = duplicateCapability(GetCurrentProcess(), source.handle, SYNCHRONIZE);
    const HANDLE lifetime[] = {owner.handle, stop.handle};
    if (WaitForMultipleObjects(ARRAYSIZE(lifetime), lifetime, FALSE, 0) != WAIT_TIMEOUT) return helperOwnerLeft;
    CleanupWatch watchdog(owner.handle, stop.handle, ready.handle);
    const auto volume = receive(4, 0);
    const auto temp = receive(5, tempAccess);
    source.close();
    auto target = volumeName(volume.handle);
    const auto sidAcl = securityDescriptor();
    const auto suffix = widen(nonce);
    const PinnedTemp directory(temp.handle, suffix, sidAcl.address);
    auto path = L"\\\\.\\" + mountPath(directory.path, suffix);
    const auto mount = api().symbol<decltype(&FspMountSet)>("FspMountSet");
    const auto remove = api().symbol<decltype(&FspMountRemove)>("FspMountRemove");
    const HANDLE gate[] = {owner.handle, stop.handle, authorized.handle};
    const auto approved = WaitForMultipleObjects(ARRAYSIZE(gate), gate, FALSE, helperStartupMs);
    if (approved != WAIT_OBJECT_0 + 2) return approved == WAIT_TIMEOUT ? helperExpired : helperOwnerLeft;
    FSP_MOUNT_DESC desc{};
    desc.VolumeHandle = volume.handle;
    desc.VolumeName = target.data();
    desc.MountPoint = path.data();
    desc.Security = sidAcl.address;
    if (!NT_SUCCESS(mount(&desc))) return helperMountFailed;
    const bool readyForParent = WaitForMultipleObjects(ARRAYSIZE(lifetime), lifetime, FALSE, 0) == WAIT_TIMEOUT && SetEvent(ready.handle);
    if (readyForParent) WaitForMultipleObjects(ARRAYSIZE(lifetime), lifetime, FALSE, INFINITE);
    const auto removed = remove(&desc);
    return !NT_SUCCESS(removed) ? static_cast<int>(removed) : readyForParent ? 0 : helperOwnerLeft;
}

void requireControlInput() {
    // The provider's control thread is the sole reader. No control stream is
    // inherited or duplicated across the elevation boundary.
    const auto input = GetStdHandle(STD_INPUT_HANDLE);
    if (GetFileType(input) != FILE_TYPE_PIPE || !PeekNamedPipe(input, nullptr, 0, nullptr, nullptr, nullptr))
        throw Failure("PROVIDER_LOST", "Workspace control input disconnected before WinFsp mount authorization.");
}

struct MountManagerHelper {
    WinHandle process, stopEvent;

    bool running() const noexcept {
        return !process || WaitForSingleObject(process.handle, 0) == WAIT_TIMEOUT;
    }

    bool stop() noexcept {
        if (!process) return true;
        SetEvent(stopEvent.handle);
        DWORD code;
        const bool clean = WaitForSingleObject(process.handle, helperCleanupMs + 1000) == WAIT_OBJECT_0 &&
            GetExitCodeProcess(process.handle, &code) && code == 0;
        process.close();
        stopEvent.close();
        return clean;
    }

    void start(HANDLE volume, HANDLE temp, const std::wstring& nonce) {
        requireControlInput();
        // Pin the exact running executable, not argv[0], PATH, or caller-supplied commands.
        const auto image = pinImage(L"\\\\?\\GLOBALROOT" + processImage(GetCurrentProcess()));
        const auto path = dosPath(image.handle, elevationFailed);
        const auto ancestors = pinDirectories(path.substr(0, std::max(size_t{3}, path.rfind(L'\\'))));
        const auto launchImage = pinImage(std::wstring(dosPrefix) + path);
        verifyMappedImage(GetCurrentProcess(), launchImage.handle);
        const auto ready = handshakeEvent(), authorized = handshakeEvent();
        stopEvent = handshakeEvent();
        const auto handleArg = [](HANDLE h) { return L" " + std::to_wstring(reinterpret_cast<UINT_PTR>(h)); };
        const auto args = L"--mount-manager " + std::to_wstring(GetCurrentProcessId()) + L" " +
            std::to_wstring(creationTime(GetCurrentProcess())) + handleArg(volume) + handleArg(temp) +
            handleArg(ready.handle) + handleArg(stopEvent.handle) + handleArg(authorized.handle) + L" " + nonce;
        wchar_t system[MAX_PATH];
        const auto length = GetSystemDirectoryW(system, ARRAYSIZE(system));
        if (!length || length >= ARRAYSIZE(system)) winFailure(elevationFailed, "Cannot locate the Windows system directory");
        const auto com = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        requireWin(SUCCEEDED(com), elevationFailed, "Cannot initialize the Windows elevation broker.");
        SHELLEXECUTEINFOW launch{};
        launch.cbSize = sizeof launch;
        launch.fMask = SEE_MASK_NOASYNC | SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI;
        launch.lpVerb = L"runas";
        launch.lpFile = path.c_str();
        launch.lpParameters = args.c_str();
        launch.lpDirectory = system;
        launch.nShow = SW_HIDE;
        const auto launched = ShellExecuteExW(&launch);
        const auto error = launched ? ERROR_SUCCESS : GetLastError();
        CoUninitialize();
        if (!launched) {
            if (error == ERROR_CANCELLED) throw Failure("WINFSP_ELEVATION_DENIED", "WinFsp Mount Manager elevation was declined.");
            winFailure(elevationFailed, "Cannot launch the WinFsp Mount Manager helper", error);
        }
        process = WinHandle{launch.hProcess};
        requireWin(static_cast<bool>(process), elevationFailed, "Windows did not return a Mount Manager helper process.");
        requireControlInput();
        if (!SetEvent(authorized.handle)) winFailure(elevationFailed, "Cannot authorize the WinFsp Mount Manager helper");
        const HANDLE handshake[] = {process.handle, ready.handle};
        const auto result = WaitForMultipleObjects(ARRAYSIZE(handshake), handshake, FALSE, helperStartupMs);
        if (result == WAIT_OBJECT_0 + 1) return;
        if (result == WAIT_TIMEOUT) throw Failure("WINFSP_ELEVATION_TIMEOUT", "WinFsp Mount Manager helper did not attach before its deadline.");
        if (result == WAIT_OBJECT_0) {
            DWORD code;
            if (!GetExitCodeProcess(process.handle, &code)) winFailure(elevationFailed, "Cannot read Mount Manager helper status");
            if (code == helperExpired) throw Failure("WINFSP_ELEVATION_TIMEOUT", "WinFsp Mount Manager helper reached its deadline.");
            if (code == helperMountFailed)
                throw Failure("WINFSP_MOUNT", "Mount Manager refused the private WinFsp directory mount.");
            if (code == helperBadTemp)
                throw Failure(mountPathFailed, "Cannot guard the WinFsp mount directory. Use an existing writable local NTFS TEMP directory.");
            throw Failure(elevationFailed, "WinFsp Mount Manager helper exited before mounting. Approve elevation as the same Windows user.");
        }
        winFailure(elevationFailed, "Cannot wait for the WinFsp Mount Manager helper");
    }
};
