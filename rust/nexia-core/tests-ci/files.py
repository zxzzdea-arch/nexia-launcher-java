# พิมพ์รายการไฟล์เก่า/ใหม่ของเซิร์ฟจำลอง (ใช้กับ synctest)
import hashlib, json, sys
def jar(n, seed): return b"PK\x03\x04" + bytes((i*seed) % 251 for i in range(n))
A=jar(300000,7); BO=jar(200000,11); BN=jar(210000,13); C=b"key=1\n"
s=lambda b: hashlib.sha1(b).hexdigest()
old=[{"path":"mods/a.jar","size":len(A),"sha1":s(A)},{"path":"mods/b.jar","size":len(BO),"sha1":s(BO)},{"path":"config/x.toml","size":len(C),"sha1":s(C)}]
new=[old[0],{"path":"mods/b.jar","size":len(BN),"sha1":s(BN)},old[2]]
print(json.dumps(old if sys.argv[1]=="old" else new))
