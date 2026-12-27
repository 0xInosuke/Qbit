// Offline interop probe. Handles public verification rows and one disposable regtest key.
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.SignatureException;
import java.security.spec.X509EncodedKeySpec;
import java.util.HexFormat;

public final class MlDsaInterop {
    private static final String ALGORITHM = "ML-DSA-65";
    private static final String PROVIDER = "SUN";
    private static final HexFormat HEX = HexFormat.of();

    // The JDK provider uses an empty FIPS 204 context. No prehash or context override.
    private enum Verdict { ACCEPT, REJECT, MALFORMED }

    private static Verdict check(KeyFactory keys, String line) throws Exception {
        String[] fields = line.split("\t", -1);
        if (fields.length != 5 || fields[0].isBlank()) {
            throw new IllegalArgumentException("Malformed verification row");
        }
        boolean expected = switch (fields[4]) {
            case "1" -> true;
            case "0" -> false;
            default -> throw new IllegalArgumentException("Expected a binary verdict");
        };
        var key = keys.generatePublic(new X509EncodedKeySpec(HEX.parseHex(fields[1])));
        byte[] signature = HEX.parseHex(fields[3]);
        if (signature.length != 3309) throw new IllegalArgumentException("Unexpected signature size");
        var verifier = Signature.getInstance(ALGORITHM, PROVIDER);
        verifier.initVerify(key);
        verifier.update(HEX.parseHex(fields[2]));
        boolean accepted;
        try {
            accepted = verifier.verify(signature);
        } catch (SignatureException error) {
            // The SUN provider reports malformed hint encodings separately from a false verdict.
            if (expected || !"Invalid hints encoding".equals(error.getMessage())) throw error;
            return Verdict.MALFORMED;
        }
        if (accepted != expected) throw new IllegalStateException("Unexpected verdict for " + fields[0]);
        return accepted ? Verdict.ACCEPT : Verdict.REJECT;
    }

    public static void main(String[] args) throws Exception {
        var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        var keys = KeyFactory.getInstance(ALGORITHM, PROVIDER);
        int count = Integer.parseInt(input.readLine());
        if (count <= 0 || count > 1000) throw new IllegalArgumentException("Invalid row count");
        int accepted = 0, malformed = 0;
        for (int i = 0; i < count; ++i) {
            Verdict result = check(keys, input.readLine());
            if (result == Verdict.ACCEPT) ++accepted;
            if (result == Verdict.MALFORMED) ++malformed;
        }

        // Publish the new key before the controller creates the output that commits to it.
        var pair = KeyPairGenerator.getInstance(ALGORITHM, PROVIDER).generateKeyPair();
        System.out.printf("%d\t%d\t%d\t%s\t%s%n", count, accepted, malformed, Runtime.version(),
                          HEX.formatHex(pair.getPublic().getEncoded()));
        System.out.flush();
        byte[] digest = HEX.parseHex(input.readLine());
        if (digest.length != 32 || input.readLine() != null) {
            throw new IllegalArgumentException("Expected exactly one Qbit digest");
        }
        var signer = Signature.getInstance(ALGORITHM, PROVIDER);
        signer.initSign(pair.getPrivate());
        signer.update("Qbit/ML-DSA-65/v1".getBytes(StandardCharsets.US_ASCII));
        signer.update((byte) 0);
        signer.update(digest);
        System.out.println(HEX.formatHex(signer.sign()));
    }
}
