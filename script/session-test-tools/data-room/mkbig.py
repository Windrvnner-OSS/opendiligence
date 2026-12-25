import sys, random; sys.path.insert(0,'/tmp/claude-0/s/065554040660/scratchpad'); import gen, os
O='/tmp/claude-0/s/065554040660/scratchpad/bigpdf/'
gen.pdf(O+'100.pdf', random.Random(1), 230, 200, images=230, kb=750)
gen.pdf(O+'400.pdf', random.Random(2), 900, 200, images=900, kb=750)
print({f:os.path.getsize(O+f)/1e6 for f in os.listdir(O)})
