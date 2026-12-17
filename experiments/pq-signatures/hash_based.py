"""Generate ordinary Compact verifiers for SHA2 and a cost decomposition for SHAKE."""

from dataclasses import dataclass
from hashlib import sha256, sha512

TAG = b"Passport/recover/v1"
WOTS_TAG = b"Passport/WOTS+/v1"


@dataclass(frozen=True)
class Profile:
    name: str
    n: int
    lg_w: int
    layers: int = 0
    height: int = 0  # h' per XMSS tree
    a: int = 0
    trees: int = 0

    @property
    def chains(self):
        length = 8 * self.n // self.lg_w
        return length + self.check_digits

    @property
    def check_digits(self):
        maximum = (8 * self.n // self.lg_w) * ((1 << self.lg_w) - 1)
        return (maximum.bit_length() + self.lg_w - 1) // self.lg_w

    @property
    def words(self):
        if not self.layers:
            return self.chains
        return 1 + self.trees * (1 + self.a) + self.layers * (self.chains + self.height)

    @property
    def recovery(self):
        return self.layers == 1

    @property
    def shake(self):
        return "SHAKE" in self.name

    @property
    def message_lengths(self):
        return tuple((bits + 7) // 8 for bits in
                     (self.a * self.trees, self.height * (self.layers - 1), self.height))


PROFILES = {p.name: p for p in (
    Profile("WOTS+-SHA2-192-w8", 24, 3),
    Profile("WOTS+-SHA2-192-w16", 24, 4),
    Profile("WOTS+-SHA2-256-w16", 32, 4),
    Profile("SLH-DSA-SHA2-192s", 24, 4, 7, 9, 14, 17),
    Profile("SLH-DSA-SHAKE-192s", 24, 4, 7, 9, 14, 17),
    Profile("SLH-DSA-SHA2-256s", 32, 4, 8, 8, 14, 22),
    Profile("SLH-DSA-SHA2-192-24", 24, 3, 1, 21, 25, 9),
    Profile("SLH-DSA-SHAKE-192-24", 24, 3, 1, 21, 25, 9),
)}


def wots_vector(p, message):
    """One deterministic public test instance, using FIPS 205 F and T_len."""
    n, bits = p.n, p.lg_w
    seed = sha256(p.name.encode()).digest()[:n]
    digest = sha256(WOTS_TAG + seed + message).digest()[:n]
    binary = "".join(f"{b:08b}" for b in digest)
    digits = [int(binary[i:i + bits], 2) for i in range(0, len(binary), bits)]
    w = 1 << bits
    check = sum(w - 1 - d for d in digits)
    digits.extend((check >> (bits * j)) % w for j in reversed(range(p.check_digits)))
    signature, ends = [], []
    for i, digit in enumerate(digits):
        node = sha256(b"public test only" + seed + bytes([i])).digest()[:n]
        for step in range(w):
            if step == digit:
                signature.append(node)
            if step < w - 1:
                address = bytes(14) + i.to_bytes(4, "big") + step.to_bytes(4, "big")
                node = sha256(seed.ljust(64, b"\0") + address + node).digest()[:n]
        ends.append(node)
    address = bytes(9) + b"\x01" + bytes(12)
    root = sha512(seed.ljust(128, b"\0") + address + b"".join(ends)).digest()[:n]
    return dict(algorithm=p.name, message=message.hex(), public_key=(seed + root).hex(),
                signature=b"".join(signature).hex())


def integer(bits):
    """Unsigned big-endian Compact expression. All intermediate sums fit in 64 bits."""
    return " + ".join(f"{b} * {1 << i}" for i, b in enumerate(reversed(bits))) or "0"


def hash_functions(p):
    n = p.n
    for name, blocks, short in (("chainHash", 1, True), ("wotsHash", p.chains, False),
                                ("pairHash", 2, False), ("forsHash", p.trees, False)):
        if not p.layers and name in ("pairHash", "forsHash"):
            continue
        data = f"Bytes<{n}>" if short else f"Vector<{blocks}, Bytes<{n}>>"
        args = f"seed: Bytes<{n}>, addr: Address, data: {data}"
        if p.shake:
            yield f"witness {name}({args}): Bytes<{n}>;"
        else:
            op, pad = ("persistentHash", 64 - n) if short else ("sha512", 128 - n)
            types = f"[Bytes<{n}>, Bytes<{pad}>, Address, {data}]"
            call = f"{op}<{types}>([seed, default<Bytes<{pad}>>, addr, data])"
            body = call if short and n == 32 else f"slice<{n}>({call}, 0)"
            yield f"circuit {name}({args}): Bytes<{n}> {{ return {body}; }}"


def header(p):
    n, b = p.n, p.lg_w
    layer, tree, kind = (4, 12, 4) if p.shake else (1, 8, 1)
    yield """pragma language_version >= 0.29;
import CompactStandardLibrary;
export ledger accepted: Bytes<32>;"""
    yield f"export ledger publicSeed: Bytes<{n}>;\nexport ledger root: Bytes<{n}>;"
    state, args, init = "", "", ""
    if not p.layers:
        state = "export ledger spent: Boolean;"
    if p.recovery:
        state = "export ledger account: Bytes<32>;\nexport ledger epoch: Uint<64>;"
        args = ", id: Bytes<32>, current: Uint<64>"
        init = "account = disclose(id); epoch = disclose(current);"
    yield state
    yield f"""constructor(s: Bytes<{n}>, r: Bytes<{n}>{args}) {{
  publicSeed = disclose(s);
  root = disclose(r);
  {init}
}}
witness octet(x: Uint<8>): Vector<8, Uint<1>>;
witness checksum(x: Uint<16>): Vector<{p.check_digits}, Uint<{b}>>;
circuit bits(x: Uint<8>): Vector<8, Uint<1>> {{
  const v = octet(x);
  assert({integer([f'v[{i}]' for i in range(8)])} == x, "invalid bits");
  return v;
}}
type Address = [Bytes<{layer}>, Bytes<{tree}>, Bytes<{kind}>, Bytes<4>, Bytes<4>, Bytes<4>];"""
    for width in sorted({4, tree}):
        reverse = ", ".join(f"x[{i}]" for i in reversed(range(width)))
        yield f"""circuit be{width}(val: Uint<{width * 8}>): Bytes<{width}> {{
  const x = val as Bytes<{width}>;
  return [{reverse}] as Bytes<{width}>;
}}"""
    yield from hash_functions(p)
    if p.shake:
        m = sum(p.message_lengths)
        yield f"witness messageHash(r: Bytes<{n}>, seed: Bytes<{n}>, pk: Bytes<{n}>, msg: Bytes<32>): Bytes<{m}>;"

    # Always synthesise every link, including the steps skipped by this signature.
    yield f"""circuit finish(seed: Bytes<{n}>, layer: Bytes<{layer}>, tree: Bytes<{tree}>,
  kp: Bytes<4>, i: Uint<32>, d: Uint<{b}>, v0: Bytes<{n}>): Bytes<{n}> {{"""
    for j in range((1 << b) - 1):
        # Inject the supplied value exactly at its signed position. This avoids
        # two uses of the preceding link in every conditional expression.
        yield f"  const h{j} = chainHash(seed, [layer, tree, default<Bytes<{kind}>>, kp, be4(i), be4({j})], v{j});"
        yield f"  const v{j+1} = d == {j+1} ? v0 : h{j};"
    yield f"  return v{(1 << b) - 1};\n}}"


class Verifier:
    """Unroll fixed tree traversals. Only dimensions and addresses known at compile time are Python constants."""

    def __init__(self, profile):
        self.p = profile
        self.lines = list(header(profile))
        self.offset = 0

    def emit(self, line):
        self.lines.append("  " + line)

    def let(self, name, expr):
        self.emit(f"const {name} = {expr};")
        return name

    def read(self):
        self.offset += 1
        return f"sig[{self.offset-1}]"

    def decompose(self, var, length):
        bits = []
        for i in range(length):
            byte = self.let(f"{var}Bits{i}", f"bits({var}[{i}])")
            bits.extend(f"{byte}[{j}]" for j in range(8))
        return bits

    def address(self, kind, height="0", index="0"):
        kp = "be4(0)" if kind == 2 else self.kp
        addr_type = f"be4({kind})" if self.p.shake else f"{kind} as Bytes<1>"
        return f"[{self.layer}, {self.tree}, {addr_type}, {kp}, be4({height}), be4({index})]"

    def path(self, node, index, depth, kind):
        for j in range(depth):
            sibling = self.read()
            left = f"{index[-1]} == 0"
            index = index[:-1]
            addr = self.address(kind, j + 1, integer(index))
            pair = f"[{left} ? {node} : {sibling}, {left} ? {sibling} : {node}]"
            node = self.let(f"node{self.offset}", f"pairHash(seed, {addr}, {pair})")
        return node

    def fors(self, md):
        p = self.p
        roots = []
        for i in range(p.trees):
            # The prefix locates this tree in the entire FORS forest.
            index = list(f"{i:0{p.trees.bit_length()}b}") + md[i*p.a:(i+1)*p.a]
            addr = self.address(3, "0", integer(index))
            node = self.let(f"leaf{i}", f"chainHash(seed, {addr}, {self.read()})")
            roots.append(self.path(node, index, p.a, 3))
        return self.let("forsRoot", f"forsHash(seed, {self.address(4)}, [{', '.join(roots)}])")

    def wots(self, message):
        p = self.p
        b, w = p.lg_w, 1 << p.lg_w
        bits = self.decompose(message, p.n)
        digits = [self.let(f"{self.prefix}d{i//b}", f"({integer(bits[i:i+b])}) as Uint<{b}>")
                  for i in range(0, len(bits), b)]
        total = self.let(self.prefix + "total", f"{len(digits)*(w-1)} - ({' + '.join(digits)})")
        cs = self.let(self.prefix + "cs", f"checksum({total})")
        check = [f"{cs}[{i}]" for i in range(p.check_digits)]
        encoded = " + ".join(f"{d} * {w**i}" for i, d in enumerate(reversed(check)))
        self.emit(f'assert({encoded} == {total}, "invalid checksum");')
        ends = [f"finish(seed, {self.layer}, {self.tree}, {self.kp}, {i}, {d}, {self.read()})"
                for i, d in enumerate(digits + check)]
        return self.let(self.prefix + "wotsRoot", f"wotsHash(seed, {self.address(1)}, [{', '.join(ends)}])")

    def indices(self):
        p, n = self.p, self.p.n
        a, t, leaf_bytes = p.message_lengths
        r = self.read()
        if p.shake:
            digest = f"messageHash({r}, seed, root, msg)"
        else:
            self.let("inner", f"sha512<[Bytes<{n}>, Bytes<{n}>, Bytes<{n}>, Bytes<2>, Bytes<32>]>([{r}, seed, root, default<Bytes<2>>, msg])")
            digest = f"sha512<[Bytes<{n}>, Bytes<{n}>, Bytes<64>, Bytes<4>]>([{r}, seed, inner, default<Bytes<4>>])"
        bits = self.decompose(self.let("digest", digest), a + t + leaf_bytes)
        height = p.height * (p.layers - 1)
        tree = bits[8*(a+t)-height:8*(a+t)]
        return bits[:p.a*p.trees], tree, bits[-p.height:]

    def build(self):
        p, n = self.p, self.p.n
        width, tree_bytes = (4, 12) if p.shake else (1, 8)
        entry = f"export circuit verify(request: Bytes<32>, sig: Vector<{p.words}, Bytes<{n}>>): [] {{"
        self.lines.append(entry)
        self.let("seed", "publicSeed")
        if p.recovery:
            self.let("msg", f'persistentHash<[Bytes<{len(TAG)}>, Bytes<32>, Uint<64>, Bytes<32>]>([pad({len(TAG)}, "{TAG.decode()}"), account, epoch, request])')
        else:
            self.let("msg", "request")
        if p.layers:
            md, tree, leaf = self.indices()
        else:
            self.emit('assert(!spent, "key already spent");')
            digest = f'persistentHash<[Bytes<{len(WOTS_TAG)}>, Bytes<{n}>, Bytes<32>]>([pad({len(WOTS_TAG)}, "{WOTS_TAG.decode()}"), seed, msg])'
            node = self.let("digest", digest)
            tree, leaf = [], []
        for i in range(max(1, p.layers)):
            self.prefix = f"l{i}_"
            self.layer = self.let(self.prefix + "layer", f"be4({i})" if p.shake else f"{i} as Bytes<{width}>")
            self.tree = self.let(self.prefix + "tree", f"be{tree_bytes}({integer(tree)})")
            self.kp = self.let(self.prefix + "kp", f"be4({integer(leaf)})")
            if i == 0 and p.layers:
                node = self.fors(md)
            node = self.wots(node)
            if p.layers:
                node = self.path(node, leaf, p.height, 2)
                tree, leaf = tree[:-p.height], tree[-p.height:]
        assert self.offset == p.words
        self.emit(f'assert({node} == root, "signature mismatch");')
        if not p.layers:
            self.emit("spent = true;")
        if p.recovery:
            self.emit("epoch = (epoch + 1) as Uint<64>;")
        self.emit("accepted = disclose(request);")
        self.lines.append("}")
        return "\n".join(self.lines) + "\n"


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", choices=PROFILES)
    selected = PROFILES[parser.parse_args().profile]
    if selected.shake:
        print("// Cost decomposition only. SHAKE witness outputs are unchecked.")
    print(Verifier(selected).build(), end="")
