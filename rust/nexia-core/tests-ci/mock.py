import http.server, json, hashlib, sys, urllib.parse, threading
def jar(n, seed): return b"PK\x03\x04" + bytes((i*seed) % 251 for i in range(n))
A=jar(300000,7); B_OLD=jar(200000,11); B_NEW=jar(210000,13); C=b"key=1\n"
sha=lambda b: hashlib.sha1(b).hexdigest()
state={'b_req':0}
def files(fresh):
    b = B_NEW
    return [{"path":"mods/a.jar","size":len(A),"sha1":sha(A)},
            {"path":"mods/b.jar","size":len(B_OLD if not fresh else b),"sha1":sha(B_OLD if not fresh else b)},
            {"path":"config/x.toml","size":len(C),"sha1":sha(C)}]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(s,*a): pass
    def send(s,code,body,ct="application/octet-stream"):
        s.send_response(code); s.send_header("Content-Length",str(len(body))); s.send_header("Content-Type",ct); s.end_headers(); s.wfile.write(body)
    def do_GET(s):
        u=urllib.parse.urlparse(s.path); q=urllib.parse.parse_qs(u.query)
        if u.path=="/api/latest": return s.send(200,b'{"version":"x"}',"application/json")
        if u.path.endswith("/manifest"):
            if s.headers.get("Authorization")!="Bearer TOK" or s.headers.get("X-Nexia-Uuid")!="u-1": return s.send(401,b'{"error":"LOGIN_EXPIRED"}',"application/json")
            return s.send(200,json.dumps({"files":files(True)}).encode(),"application/json")
        if u.path.endswith("/file"):
            if s.headers.get("Authorization")!="Bearer TOK" or s.headers.get("X-Nexia-Uuid")!="u-1": return s.send(401,b"")
            p=q["path"][0]
            body={"mods/a.jar":A,"config/x.toml":C,"mods/b.jar":B_NEW}[p]  # b changed on server: old sha won't match
            rng=s.headers.get("Range")
            if rng:
                o=int(rng.split("=")[1].split("-")[0]); s.send_response(206); s.send_header("Content-Length",str(len(body)-o)); s.send_header("Content-Range",f"bytes {o}-{len(body)-1}/{len(body)}"); s.end_headers(); s.wfile.write(body[o:]); return
            return s.send(200,body)
        s.send(404,b"")
srv=http.server.ThreadingHTTPServer(("127.0.0.1",int(sys.argv[1])),H); srv.serve_forever()
