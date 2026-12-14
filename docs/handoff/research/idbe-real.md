# IDBE: verified against Nintendo's live servers (14 Dec 2026)

Fetched with curl (TLS verification ON, no client certificate):
- https://idbe-wup.cdn.nintendo.net/icondata/1A/0005000010101A00.idbe -> 200, 73858 bytes (= 2 + 0x12080)
- https://idbe-wup.cdn.nintendo.net/icondata/1A/0005000010101A00-0.idbe -> 200, 73858 bytes (versioned URL works)
- https://idbe-ctr.cdn.nintendo.net/icondata/08/0004000000030800.idbe -> 200, 14034 bytes (= 2 + 0x36D0)

TLS: the server certificate (CN=*.cdn.nintendo.net) is issued by Nintendo's private root
"Nintendo Class 2 CA - G3" (SHA-1 FA:B5:6C:4C:C7:CF:F5:07:1D:40:B6:B0:07:38:61:D2:90:CA:2A:1A, matches devkitPro wut nssl.h),
not a public CA. Upstream fetches must add this CA to the trusted set (keep verification on). No mTLS/client certificate is required.
Source of the CA: github.com/larsenv/NintendoCerts 0005001B10054000/scerts/CACERT_NINTENDO_CLASS2_CA_G3.der.

Decryption per the kinnay wiki is correct: byte 0 = 0, byte 1 = key type (both samples use key type 1), AES-128-CBC,
IV a46987ae47d82bb4fa8abc0450285fa4, no padding; SHA-256 over plaintext[0x20:] equals plaintext[0:0x20] for both.

Wii U (big-endian): title id 0005000010101A00 at 0x20, version 0 at 0x28.
 bytes 0x2C..0x50: 00000000 00000002 800ac080 80c08080 8080 8080 c0c0c0c0 00000000 0000000000000000 (unknown; preserve)
 language 0 (JP) short/long empty, publisher "Nintendo"; languages 1, 2: short = long = "LEGO® CITY UNDERCOVER", publisher "Nintendo"
 TGA at 0x2050 (0x1002C bytes): header 00 00 02 00 00 00 00 00 00 00 00 00 80 00 80 00 20 08
   (ID length 0, no colour map, type 2 = uncompressed true-colour, origin 0,0, width 128, height 128, 32 bpp,
    descriptor 0x08 = 8 alpha bits, bottom-left origin), then 128*128*4 BGRA pixels (0x10000), then the 26-byte
    TGA 2.0 footer: 8 zero bytes (extension/developer offsets) + "TRUEVISION-XFILE." + NUL. 18 + 0x10000 + 26 = 0x1002C.
 trailing 4 bytes at 0x1207C: 00000000.

3DS (little-endian): title id 0004000000030800, version 2112 (0x840) at 0x28.
 bytes 0x2C..0x50: 00000000 02000000 00860000 00000000 00000000 00000000 00060300 ff0f0000 00000000 (unknown; preserve)
 languages 0-2: "MARIO KART 7" / "MARIO KART 7" / "Nintendo"
 24x24 RGB565 at 0x2050, 48x48 RGB565 at 0x24D0 (SMDH tiled order).

- Missing title on the real server: https://idbe-wup.cdn.nintendo.net/icondata/00/0005000010FFFF00.idbe -> HTTP 403 (231-byte error body), not 404. Treat 403/404 as "no icon".
- src/lib/upstream.js on the main branch (get/getBuffer/downloadToFile) already handles the Nintendo CA, proxies and an optional client cert: use it for every Nintendo request.
- 403 body is S3-style XML <Error><Code>AccessDenied</Code>...: what S3 returns for a missing key. Verified identical with and without a Wii U client certificate (no mTLS involved); real titles return 200 without one.

# Nintendo content CDN (for the downloader), checked 14 Dec 2026 from a sandbox that only proxies HTTPS
- https://ccs.cdn.wup.shop.nintendo.net, https://nus.cdn.wup.shop.nintendo.net: certificate name mismatch (Akamai default cert): these CDN hosts are plain-HTTP only. Use http:// (the defaults), as NUSspli/WiiUDownloader do.
- https://ccs.wup.shop.nintendo.net (UncachedContentPrefixURL): server cert from "Nintendo CA - G3"; requires a client certificate (handshake failure without one). With a WIIU_WOOD_1 client cert the handshake succeeds but CCS answers HTTP 401 (Cemu uses WIIU_COMMON_1 for these services). Optional; never required for the http CDN.
- src/lib/upstream.js trusts both Nintendo roots and supports an operator-supplied client cert file (upstream.clientCertFile).

# CCS over HTTPS with the WIIU_COMMON_1 client certificate (verified 14 Dec 2026)
- https://ccs.wup.shop.nintendo.net/ccs/download/<TID>/tmd WITH the WIIU_COMMON_1 client cert (cert+key PEM) returns real TMDs:
  0005001010040000 (Wii U Menu EUR) v226, 10 contents; 000500101000400A v15848, 74 contents; 0005000010144F00 v16, 25 contents. All parse.
- Without the client cert the TLS handshake fails (the server requests a cert from "Nintendo CA - G3").
- This HTTPS "uncached" host is the ONLY CDN route reachable from an HTTPS-only network (the plain-HTTP ccs.cdn.*/nus.cdn.* hosts are not proxied here).
- DOWNLOADER PLAN: default to the http cached CDN (ccs.cdn.*) like NUSspli/WiiUDownloader, but add a per-platform setting to use the
  https uncached host (ccs.wup.shop.nintendo.net, nus.wup.shop... for system) WITH upstream.clientCertFile, so operators behind
  HTTPS-only egress (and this sandbox) can still mirror. src/lib/upstream.js already does the mTLS + Nintendo CA. The content
  files (.app/.h3) and cetk live under the same /ccs/download/<TID>/ path on that host.
