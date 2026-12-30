# -*- coding: utf-8 -*-
"""从本机 Edge / Chrome 的 Local Storage 里读取 1.tongji.edu.cn 的登录会话，
写入同目录 config.json 的 token / aesKey / aesIv / studentId。

用法: python extract.py   （需要先用该浏览器登录 1.tongji.edu.cn 并打开过选课页面）
"""
import os, glob, json, io, sys


def varint(b, i):
    r = 0; s = 0
    while True:
        c = b[i]; i += 1
        r |= (c & 0x7f) << s
        if not (c & 0x80): break
        s += 7
    return r, i


def parse_block(data, entries):
    num = int.from_bytes(data[-4:], 'little')
    limit = len(data) - 4 - 4 * num
    i = 0; key = b''
    while i < limit:
        shared, i = varint(data, i); non_shared, i = varint(data, i); vlen, i = varint(data, i)
        key = key[:shared] + data[i:i + non_shared]; i += non_shared
        val = data[i:i + vlen]; i += vlen
        entries.append((key, val))


def snappy(b):
    n, i = varint(b, 0); out = bytearray()
    while i < len(b):
        tag = b[i]; i += 1; t = tag & 3
        if t == 0:
            ln = tag >> 2
            if ln < 60: ln += 1
            else:
                k = ln - 59; ln = int.from_bytes(b[i:i + k], 'little') + 1; i += k
            out += b[i:i + ln]; i += ln
        else:
            if t == 1:
                ln = 4 + ((tag >> 2) & 7); off = ((tag >> 5) << 8) | b[i]; i += 1
            elif t == 2:
                ln = (tag >> 2) + 1; off = int.from_bytes(b[i:i + 2], 'little'); i += 2
            else:
                ln = (tag >> 2) + 1; off = int.from_bytes(b[i:i + 4], 'little'); i += 4
            for _ in range(ln): out.append(out[-off])
    return bytes(out)


def read_store(base):
    """读取一个 leveldb 目录（*.ldb + *.log）里的全部键值。"""
    ents = []
    for f in glob.glob(os.path.join(base, '*.ldb')):
        try:
            d = open(f, 'rb').read(); fo = d[-48:]; i = 0
            mo, i = varint(fo, i); ms, i = varint(fo, i); io_, i = varint(fo, i); is_, i = varint(fo, i)
            idx = d[io_:io_ + is_]
            if d[io_ + is_] == 1: idx = snappy(idx)
            num = int.from_bytes(idx[-4:], 'little'); limit = len(idx) - 4 - 4 * num
            i = 0; key = b''; hs = []
            while i < limit:
                sh, i = varint(idx, i); ns, i = varint(idx, i); vl, i = varint(idx, i)
                key = key[:sh] + idx[i:i + ns]; i += ns; v = idx[i:i + vl]; i += vl
                h, j = varint(v, 0); sz, j = varint(v, j); hs.append((h, sz))
            for h, sz in hs:
                blk = d[h:h + sz]; c = d[h + sz]
                if c == 0: parse_block(blk, ents)
                elif c == 1: parse_block(snappy(blk), ents)
        except Exception:
            pass
    for f in glob.glob(os.path.join(base, '*.log')):
        try:
            d = open(f, 'rb').read()
            for base0 in range(0, len(d), 32768):
                blk = d[base0:base0 + 32768]; i = 0
                while i + 7 <= len(blk):
                    ln = int.from_bytes(blk[i + 4:i + 6], 'little'); typ = blk[i + 6]
                    rec = blk[i + 7:i + 7 + ln]; i += 7 + ln
                    if typ not in (1, 2) or len(rec) < 12: continue
                    cnt = int.from_bytes(rec[8:12], 'little'); j = 12
                    for _ in range(cnt):
                        tg = rec[j]; j += 1
                        kl, j = varint(rec, j); k = rec[j:j + kl]; j += kl
                        v = b''
                        if tg == 1:
                            vl, j = varint(rec, j); v = rec[j:j + vl]; j += vl
                        ents.append((k, v))
        except Exception:
            pass
    return ents


def parse_session(ents):
    hits = []
    for k, v in ents:
        if b'1.tongji.edu.cn' not in k:
            continue
        uk = k[:-8]; parts = uk.split(b'\x00')
        nm = parts[-1].lstrip(b'\x01').decode('latin-1') if len(parts) > 1 else 'META'
        if nm in ('sessionid', 'sessiondata', 'isLogin'):
            seq = int.from_bytes(k[-8:-1], 'little') >> 8
            hits.append((seq, nm, v))
    hits.sort()
    out = {}
    maxseq = 0
    for seq, nm, v in hits:
        maxseq = max(maxseq, seq)
        body = v[1:] if v[:1] in (b'\x00', b'\x01') else v
        try:
            if nm == 'sessionid':
                out['sessionid'] = body.decode('latin-1').strip()
            elif nm == 'sessiondata':
                txt = body.decode('utf-16-le', errors='ignore') if b'\x00' in body[:20] else body.decode('utf-8', errors='ignore')
                s = txt[txt.find('{'): txt.rfind('}') + 1]
                j = json.loads(s)
                out['aesKey'] = j.get('aesKey'); out['aesIv'] = j.get('aesIv')
                out['uid_from_sd'] = j.get('uid')
        except Exception:
            pass
    return out, maxseq


def candidate_dirs():
    roots = [
        os.path.expandvars(r'%LOCALAPPDATA%\Microsoft\Edge\User Data'),
        os.path.expandvars(r'%LOCALAPPDATA%\Microsoft\Edge Beta\User Data'),
        os.path.expandvars(r'%LOCALAPPDATA%\Microsoft\Edge Dev\User Data'),
        os.path.expandvars(r'%LOCALAPPDATA%\Google\Chrome\User Data'),
        os.path.expandvars(r'%LOCALAPPDATA%\Google\Chrome Beta\User Data'),
        os.path.expandvars(r'%LOCALAPPDATA%\Chromium\User Data'),
    ]
    res = []
    for root in roots:
        if not os.path.isdir(root):
            continue
        for prof in glob.glob(os.path.join(root, 'Default')) + glob.glob(os.path.join(root, 'Profile *')):
            d = os.path.join(prof, 'Local Storage', 'leveldb')
            if os.path.isdir(d):
                res.append(d)
    return res


def main():
    best = None   # (maxseq, out, path)
    for d in candidate_dirs():
        out, maxseq = parse_session(read_store(d))
        if not out.get('sessionid') and not out.get('aesKey'):
            continue
        print('found:', d, 'seq=', maxseq, 'sessionid=', bool(out.get('sessionid')), 'aesKey=', bool(out.get('aesKey')))
        if best is None or maxseq > best[0]:
            best = (maxseq, out, d)
    if not best:
        print('没有找到 1.tongji.edu.cn 的登录会话。')
        print('请先用 Edge 或 Chrome 打开 https://1.tongji.edu.cn 登录，并进入过一次「个人选课」页面，再运行本脚本。')
        print('也可以改用: node grab.js capture  把打印的 JS 粘到该页面 F12 控制台里，手动把输出填进 config.json。')
        return 1
    _, out, where = best
    print('use:', where)
    target = {}
    if out.get('sessionid'):
        target['token'] = out['sessionid']
    if out.get('aesKey'):
        target['aesKey'] = out['aesKey']
    if out.get('aesIv'):
        target['aesIv'] = out['aesIv']
    if out.get('uid_from_sd'):
        target['studentId'] = out['uid_from_sd']
    here = os.path.dirname(os.path.abspath(__file__))
    with io.open(os.path.join(here, 'captured.json'), 'w', encoding='utf-8') as f:
        json.dump(target, f, ensure_ascii=False, indent=2)
    cfgp = os.path.join(here, 'config.json')
    try:
        with io.open(cfgp, encoding='utf-8-sig') as f:
            cfg = json.load(f)
        for k in ('token', 'aesKey', 'aesIv', 'studentId'):
            if target.get(k):
                cfg[k] = target[k]
        with io.open(cfgp, 'w', encoding='utf-8') as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
        print('config.json 已更新: ' + ', '.join([k for k in target]))
        print('studentId=' + str(cfg.get('studentId', '')))
    except Exception as e:
        print('config.json 更新失败:', e)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
