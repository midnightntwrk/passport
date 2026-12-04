"""Exact range constraints using ZKIR byte assignments for wide integers."""

from circuit import Circuit, Unsatisfied, Wire, value


class ByteRangeCircuit(Circuit):
    def __init__(self, stream, shell, inputs):
        super().__init__(stream, shell, inputs)
        self.known_widths = {}

    def native_encoding(self, data):
        result = Wire(f"%w{self.next_id}", data.value)
        self.next_id += 1
        self.emit("encode", input=data.name, outputs=[result.name])
        return result

    def hint(self, n, bits):
        if not 8 <= bits <= 248:
            return super().hint(n, bits)
        if not 0 <= n < 1 << bits:
            raise Unsatisfied(f"outside {bits}-bit range")
        size = (bits + 7) // 8
        # Bytes<1..31> occupies one Compact witness field. Native synthesis
        # assigns each of its bytes with a byte-range lookup. Encoding is an
        # injective little-endian integer because the largest width is 248.
        self.witness.append(n)
        raw = self.output("private_input", n, type=f"Bytes<{size}>", guard=None)
        high_bits = bits % 8
        if high_bits:
            high = self.output("nth", n >> (8 * (size - 1)), bytes=raw.name, index=size - 1)
            super().bounded(self.native_encoding(high), high_bits)
        word = self.native_encoding(raw)
        self.known_widths[word.name] = bits
        return word

    def bounded(self, x, bits):
        if not isinstance(x, Wire) or not 8 <= bits <= 248:
            return super().bounded(x, bits)
        if self.known_widths.get(x.name, 249) > bits:
            # A separate, range-constrained assignment and an equality bind
            # the original field even when no later operation consumes x.
            bounded_copy = self.hint(value(x), bits)
            self.require(x, bounded_copy, "byte-backed integer range")
            self.known_widths[x.name] = bits
        return x
