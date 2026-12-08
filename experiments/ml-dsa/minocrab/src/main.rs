//! Apply MinoCrab's finish pipeline to an already-emitted Compact verifier.
use minocrab_ir::passes;
use minocrab_zkir::{read_zkir, write_zkir};
use serde_json::json;
use std::env;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::Arc;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().collect();
    let [_, source, output] = args.as_slice() else {
        return Err("usage: ml-dsa-minocrab-pass SOURCE.zkir OUTPUT.zkir".into());
    };
    let mut ir = read_zkir(source)?;
    let native_inputs = passes::native_inputs(&ir);
    let original = Arc::unwrap_or_clone(ir.instructions);
    let before = original.len();
    let folded = passes::fold_immediate_copies(original);
    let after_fold = folded.len();
    let checked = passes::drop_true_asserts(folded);
    let after_asserts = checked.len();
    // These finished entry points carry all observations in their ZKIR
    // instructions (Impact, transcript reads and Output).
    let simplified = passes::simplify(checked, &native_inputs, &[]);
    let after_simplify = simplified.len();
    let deduplicated = passes::dedup_range_constraints(simplified);
    let after_dedup = deduplicated.len();
    ir.instructions = Arc::new(deduplicated);
    let mut writer = BufWriter::new(File::create_new(output)?);
    write_zkir(&ir, &mut writer, output)?;
    writer.flush()?;
    println!(
        "{}",
        json!({
            "input": before,
            "fold_immediate_copies": after_fold,
            "drop_true_asserts": after_asserts,
            "simplify": after_simplify,
            "dedup_range_constraints": after_dedup
        })
    );
    Ok(())
}
