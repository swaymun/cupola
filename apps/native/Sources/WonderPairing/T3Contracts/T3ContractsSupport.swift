import Foundation

// Hand-written support for the generated T3 contract types (T3Contracts.generated.swift).
// The generator is clients/t3/schema/generate.ts; see clients/t3/schema/README.md.

/// Any JSON value: T3's `Schema.Unknown` fields and the payload of an unknown union member.
public enum T3JSON: Codable, Sendable, Hashable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([T3JSON])
    case object([String: T3JSON])

    public init(from decoder: any Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([T3JSON].self) {
            self = .array(value)
        } else {
            self = .object(try container.decode([String: T3JSON].self))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .string(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        }
    }
}

/// A coding key for any name: reads a union's tag before choosing the member type.
public struct T3AnyKey: CodingKey, Hashable, Sendable {
    public let stringValue: String
    public var intValue: Int? { nil }

    public init(_ name: String) { stringValue = name }
    public init?(stringValue: String) { self.stringValue = stringValue }
    public init?(intValue: Int) { nil }

    /// The string under `key` when the value is an object that has one, else nil (an unknown member).
    public static func tag(_ key: String, in decoder: any Decoder) throws -> String? {
        guard let container = try? decoder.container(keyedBy: T3AnyKey.self) else { return nil }
        return try? container.decodeIfPresent(String.self, forKey: T3AnyKey(key))
    }
}
