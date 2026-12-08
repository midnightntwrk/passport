// Build with Xcode 26 or later. Writes only a public test vector to stdout.
import CryptoKit
import Foundation

struct Fixture: Encodable {
    let algorithm: String
    let signer: String
    let publicKey: String
    let message: String
    let context: String
    let signature: String
    let secondMessage: String
    let secondSignature: String
}

extension Data {
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}

enum TestFailure: Error {
    case unsupportedOS, invalidArguments, signatureCheck
}

@available(macOS 26.0, *)
func sign() throws {
    guard CommandLine.arguments.count == 2 else { throw TestFailure.invalidArguments }
    let parameterSet = CommandLine.arguments[1]
    let message = Data(SHA256.hash(data: Data("Passport ML-DSA circuit fixture v1".utf8)))
    let secondMessage = Data(SHA256.hash(data: Data("Passport ML-DSA circuit fixture v2".utf8)))

    let publicKey: Data
    let signMessage: (Data) throws -> Data
    let verify: (Data, Data, Data) -> Bool
    switch parameterSet {
    case "65":
        let key = try SecureEnclave.MLDSA65.PrivateKey()
        publicKey = key.publicKey.rawRepresentation
        signMessage = key.signature(for:)
        verify = key.publicKey.isValidSignature(_:for:context:)
    case "87":
        let key = try SecureEnclave.MLDSA87.PrivateKey()
        publicKey = key.publicKey.rawRepresentation
        signMessage = key.signature(for:)
        verify = key.publicKey.isValidSignature(_:for:context:)
    default: throw TestFailure.invalidArguments
    }

    let signature = try signMessage(message)
    let secondSignature = try signMessage(secondMessage)
    guard verify(signature, message, Data()),
          verify(secondSignature, secondMessage, Data()),
          !verify(signature, secondMessage, Data()),
          !verify(secondSignature, message, Data()),
          !verify(signature, message, Data([1])) else { throw TestFailure.signatureCheck }
    let fixture = Fixture(algorithm: "ML-DSA-" + parameterSet, signer: "CryptoKit.SecureEnclave",
                          publicKey: publicKey.hex, message: message.hex, context: "",
                          signature: signature.hex, secondMessage: secondMessage.hex,
                          secondSignature: secondSignature.hex)
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    FileHandle.standardOutput.write(try encoder.encode(fixture))
    FileHandle.standardOutput.write(Data([10]))
}

do {
    guard #available(macOS 26.0, *) else { throw TestFailure.unsupportedOS }
    try sign()
} catch {
    FileHandle.standardError.write(Data("apple-sign: \(error)\n".utf8))
    exit(1)
}
