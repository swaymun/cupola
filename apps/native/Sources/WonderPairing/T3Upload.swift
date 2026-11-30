import Foundation

/// A composer attachment's way to T3, as T3's own clients send one
/// (`packages/client-runtime/src/state/attachments.ts` at t3code@24e77473):
/// `attachments.createUploadUrl` mints a signed link for the file's name, type
/// and size, the bytes go to that link, and `message.dispatch` names the
/// attachment by the ID T3 minted.
///
/// The phone reaches the link through the computer's sealed `http.request`
/// with `upload` (docs/protocol/RPC.md, "HTTP through `http.request`",
/// Uploads; `clients/t3/cupola/modules/http-bridge/README.md`): chunks of at
/// most 128 KiB which the computer stages, checks whole (SHA-256, size, the
/// format the type promises) and hands to T3 in one POST.
public enum T3Upload {
    public static let mintTag = "attachments.createUploadUrl"

    /// One chunk: the sealed channel's limit (`MAX_CHUNK_BYTES`).
    public static let chunkBytes = 128 * 1024
    /// T3's limits (`PROVIDER_SEND_TURN_MAX_IMAGE_BYTES`, `..._MAX_FILE_BYTES`).
    public static let maxImageBytes = 10 * 1024 * 1024
    public static let maxFileBytes = 50 * 1024 * 1024
    /// How many times one upload asks the computer where to go on (a lost
    /// answer, a reconnect), as the extension does.
    public static let maxResumes = 6

    /// Why an attachment did not reach T3. Each has one sentence for its chip.
    public enum Failure: Error, Equatable, Sendable {
        /// Larger than T3 takes (`limit` bytes), found here or by the computer.
        case tooLarge(limit: Int)
        /// The bytes are not the format the file's type promises.
        case wrongType
        /// The computer received other bytes than were sent.
        case integrity
        /// The computer is staging as many of this phone's uploads as it holds.
        case busy
        /// T3 did not answer the computer.
        case unavailable
        /// T3 no longer knows the link (it lives ten minutes).
        case expired
        /// The connection dropped and the upload could not go on.
        case interrupted
        /// T3 or the computer refused it, in their words.
        case refused(String)

        public var sentence: String {
            switch self {
            case .tooLarge(let limit):
                "This file is too large to attach. Files can be up to \(limit / (1024 * 1024)) MB."
            case .wrongType: "This file isn’t the kind of file its name says, so it wasn’t attached."
            case .integrity: "The file changed while it was being sent. Try again."
            case .busy: "Too many files are being sent at once. Try again in a moment."
            case .unavailable: "Your computer’s chat service didn’t answer. Try again."
            case .expired: "This upload took too long to start. Try again."
            case .interrupted: "The connection to your computer dropped while sending. Try again."
            case .refused(let reason): "Your computer didn’t take this file: \(reason)"
            }
        }

        /// The computer's refusal by its code (`uploads.ts` `errorCodes`).
        static func named(_ code: String?) -> Failure? {
            switch code {
            case "upload_too_large": .tooLarge(limit: maxFileBytes)
            case "upload_type_mismatch": .wrongType
            case "upload_integrity": .integrity
            case "upload_busy": .busy
            case "t3_unavailable": .unavailable
            default: nil
            }
        }
    }

    /// `AttachmentCreateUploadUrlInput`: an image T3 sends to a provider, or a file.
    public struct MintInput: Encodable, Sendable, Equatable {
        public let type: String
        public let name: String
        public let mimeType: String
        public let sizeBytes: Int
    }

    /// `AttachmentCreateUploadUrlResult`.
    public struct Minted: Decodable, Sendable, Equatable {
        public let attachmentId: String
        public let relativeUrl: String
        public init(attachmentId: String, relativeUrl: String) { self.attachmentId = attachmentId; self.relativeUrl = relativeUrl }
    }

    /// What T3 is asked to mint for a file of `mimeType` holding `sizeBytes`:
    /// one of T3's four image types within its image limit is an image, and
    /// anything else is a file. Throws `tooLarge` past T3's file limit.
    public static func mintInput(name: String, mimeType: String, sizeBytes: Int) throws -> MintInput {
        let mime = String(mimeType.trimmingCharacters(in: .whitespaces).lowercased().prefix(100))
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = trimmed.isEmpty ? "Attachment" : String(trimmed.prefix(255))
        if T3Composer.imageTypes.contains(mime), sizeBytes <= maxImageBytes {
            return MintInput(type: "image", name: label, mimeType: mime, sizeBytes: sizeBytes)
        }
        guard sizeBytes <= maxFileBytes else { throw Failure.tooLarge(limit: maxFileBytes) }
        return MintInput(type: "file", name: label, mimeType: mime.isEmpty ? "application/octet-stream" : mime, sizeBytes: sizeBytes)
    }

    /// The attachment `message.dispatch` names for a minted upload.
    public static func attachment(_ minted: Minted, input: MintInput) -> T3ChatAttachment {
        input.type == "image"
            ? .image(T3ChatImageAttachment(id: minted.attachmentId, mimeType: input.mimeType, name: input.name,
                                           sizeBytes: input.sizeBytes, type: "image"))
            : .file(T3ChatFileAttachment(id: minted.attachmentId, mimeType: input.mimeType, name: input.name,
                                         sizeBytes: input.sizeBytes, type: "file"))
    }

    /// The sealed path for T3's signed `relativeUrl`
    /// (`/api/attachments/upload/<token>?…`), query unchanged.
    public static func sealedPath(_ relativeUrl: String) -> String? {
        let prefix = "/api/attachments/upload/"
        guard relativeUrl.hasPrefix(prefix) else { return nil }
        let rest = relativeUrl.dropFirst(prefix.count)
        let token = rest.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first ?? ""
        guard !token.isEmpty, !token.contains("/"), !rest.contains("..") else { return nil }
        return "/api/v1/t3/attachments/upload/" + rest
    }

    /// The computer's answer to one chunk: `status`, how many bytes it holds
    /// (`staged`), its refusal code and the body (T3's own words on a refusal).
    public struct Answer: Sendable, Equatable {
        public let status: Int
        public let staged: Int?
        public let errorCode: String?
        public let body: Data
        public init(status: Int, staged: Int? = nil, errorCode: String? = nil, body: Data = Data()) {
            self.status = status; self.staged = staged; self.errorCode = errorCode; self.body = body
        }
    }

    /// One sealed `http.request` POST of `chunk` at `offset` with `upload`.
    public typealias Send = (_ path: String, _ chunk: Data, _ offset: Int, _ total: Int, _ sha256: String,
                             _ contentType: String) async throws -> Answer

    /// Sends `data` to the minted link in chunks, going on from what the
    /// computer holds when an answer is lost. Returns when T3 has the file;
    /// throws the `Failure` otherwise. `progress` hears each acknowledged size.
    public static func send(_ data: Data, sha256: String, contentType: String, relativeUrl: String,
                            send: Send, progress: (Int, Int) async -> Void = { _, _ in },
                            isolation: isolated (any Actor)? = #isolation) async throws {
        guard let path = sealedPath(relativeUrl) else { throw Failure.expired }
        let total = data.count
        var offset = 0, resumes = 0
        while true {
            try Task.checkCancellation()
            let start = data.startIndex + offset
            let chunk = data.subdata(in: start ..< min(start + chunkBytes, data.endIndex))
            let answer: Answer
            do { answer = try await send(path, chunk, offset, total, sha256, contentType) }
            catch is CancellationError { throw CancellationError() }
            catch {
                // The connection dropped or the call went unanswered: the same
                // chunk again; a chunk that did land is answered with `staged`.
                try Task.checkCancellation()
                resumes += 1
                guard resumes <= maxResumes else { throw Failure.interrupted }
                continue
            }
            if answer.status == 202, let staged = answer.staged, staged > offset, staged < total {
                offset = staged
                await progress(offset, total)
                continue
            }
            if answer.status == 409, answer.errorCode == "upload_offset", let staged = answer.staged {
                resumes += 1
                guard resumes <= maxResumes, staged <= total else { throw Failure.interrupted }
                // From what the computer holds. When that is everything (it is handing the
                // file to T3), the empty chunk asks again until it answers for the whole file.
                offset = staged
                continue
            }
            if (200 ..< 300).contains(answer.status), answer.status != 202 {
                await progress(total, total)
                return
            }
            if let named = Failure.named(answer.errorCode) { throw named }
            // T3's own refusal: an expired or altered link is its 404; anything else in its words.
            if answer.status == 404 { throw Failure.expired }
            throw Failure.refused(said(answer.body) ?? "it answered \(answer.status).")
        }
    }

    /// A short sentence in a refusal's body: plain text, or a JSON `message` or `error`.
    static func said(_ body: Data) -> String? {
        guard !body.isEmpty, body.count <= 2048, let text = String(data: body, encoding: .utf8) else { return nil }
        var sentence = text
        if let object = try? JSONSerialization.jsonObject(with: body, options: [.fragmentsAllowed]) {
            if let string = object as? String { sentence = string }
            else if let fields = object as? [String: Any] {
                guard let string = (fields["message"] ?? fields["error"]) as? String else { return nil }
                sentence = string
            } else { return nil }
        }
        sentence = sentence.trimmingCharacters(in: .whitespacesAndNewlines)
        return sentence.isEmpty || sentence.count > 300 ? nil : sentence
    }

    /// Mints the link, sends the bytes and returns the attachment Send names.
    public static func upload(_ data: Data, sha256: String, name: String, mimeType: String,
                              call: (_ tag: String, _ payload: Data) async throws -> Data,
                              send: Send, progress: (Int, Int) async -> Void = { _, _ in },
                              isolation: isolated (any Actor)? = #isolation) async throws -> T3ChatAttachment {
        let input = try mintInput(name: name, mimeType: mimeType, sizeBytes: data.count)
        let minted: Minted
        do { minted = try JSONDecoder().decode(Minted.self, from: try await call(mintTag, try JSONEncoder().encode(input))) }
        catch let error as T3RPCError {
            switch error {
            case .failure(let typed): throw Failure.refused(typed.message.flatMap { $0.isEmpty ? nil : $0 } ?? "it couldn’t be saved.")
            case .refused(_, let message): throw Failure.refused(message)
            case .defect, .malformed: throw Failure.unavailable
            default: throw Failure.interrupted
            }
        } catch is DecodingError { throw Failure.unavailable }
        // A link whose upload failed is left to expire (ten minutes): the phone's
        // T3 socket may not call `attachments.delete`.
        try await Self.send(data, sha256: sha256, contentType: input.mimeType, relativeUrl: minted.relativeUrl,
                            send: send, progress: progress)
        return attachment(minted, input: input)
    }
}
