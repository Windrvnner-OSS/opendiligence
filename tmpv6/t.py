import socket,threading
def go(f,a,k,data=b"\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x07example\x03com\x00\x00\x01\x00\x01"):
    s=socket.socket(f,k); s.settimeout(1)
    try: s.connect(a)
    except Exception as e: print(a,e)
    if data:
        try: s.send(data)
        except Exception as e: print(e)
    s.close()
v6=socket.AF_INET6;v4=socket.AF_INET;T=socket.SOCK_STREAM;U=socket.SOCK_DGRAM
go(v6,("2001:4860:4860::8888",443),U,None)
go(v6,("2001:4860:4860::8888",443),U,b"x")
go(v6,("2001:db8::1",443),T,None)
go(v6,("::ffff:192.0.2.1",443),T,None)
go(v4,("192.0.2.1",443),U,b"x")
go(v4,("127.0.0.53",53),U)
go(v6,("::1",53),U)
go(v6,("::1",8080),T)
t=threading.Thread(target=go,args=(v4,("192.0.2.9",53),U)); t.start(); t.join()
s=socket.socket(v4,U); s.sendto(b"\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x04wpad\x00\x00\x01\x00\x01",("192.0.2.7",53)); s.sendto(b"x",("192.0.2.8",999))
a,b=socket.socketpair(); a.send(b"hi")
