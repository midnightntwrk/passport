//! Evaluate the same serialised proof preimage as the WASM checker on a native host.
use midnight_serialize::tagged_deserialize;
use midnight_transient_crypto::proofs::ProofPreimage;
use midnight_zkir::IrSource;
use std::{env, fs, io, process::ExitCode};

fn main() -> io::Result<ExitCode> {
    let path = env::args_os().nth(1).expect("expected a .bzkir file");
    let binary = fs::read(path)?;
    let ir: IrSource = tagged_deserialize(binary.as_slice())?;
    let preimage: ProofPreimage = tagged_deserialize(io::stdin().lock())?;
    match preimage.check(&ir) {
        Ok(_) => Ok(ExitCode::SUCCESS),
        Err(error) => {
            eprintln!("{error}");
            Ok(ExitCode::from(2))
        }
    }
}
