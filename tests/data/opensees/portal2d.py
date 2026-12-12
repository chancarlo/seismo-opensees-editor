# 2D portal frame using star import, a helper module and a timeSeries file.
from openseespy.opensees import *
from helper2d import column_tags

wipe()
model('basic', '-ndm', 2, '-ndf', 3)
node(1, 0.0, 0.0); node(2, 6.0, 0.0); node(3, 0.0, 3.5); node(4, 6.0, 3.5)
fix(1, 1, 1, 1); fix(2, 1, 1, 1)
geomTransf('Linear', 1)
for t, (a, b) in zip(column_tags(), [(1, 3), (2, 4)]):
    element('elasticBeamColumn', t, a, b, 0.1, 3.0e7, 1.0e-3, 1)
element('elasticBeamColumn', 3, 3, 4, 0.1, 3.0e7, 2.0e-3, 1)
mass(3, 10.0, 0.0, 0.0); mass(4, 10.0, 0.0, 0.0)
timeSeries('Path', 2, '-dt', 0.01, '-filePath', 'accel.txt', '-factor', 9.81)
lam = eigen(1)
