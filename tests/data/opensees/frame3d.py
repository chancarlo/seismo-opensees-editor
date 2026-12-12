# Small 3D test model: beams, columns, fibre section, truss, shell, zeroLength,
# constraints, loads, a recorder and a gravity analysis (which the viewer must not run).
import openseespy.opensees as ops

ops.wipe()
ops.model('basic', '-ndm', 3, '-ndf', 6)
H, L = 3.0, 4.0
tag = 1
for j, y in enumerate((0.0, 5.0)):
    for i, x in enumerate((0.0, L)):
        ops.node(tag, x, y, 0.0)
        ops.fix(tag, 1, 1, 1, 1, 1, 1)
        ops.node(tag + 10, x, y, H, '-mass', 2.0, 2.0, 0.0, 0.0, 0.0, 0.0)
        tag += 1
ops.node(100, L / 2, 2.5, H)
ops.fix(100, 0, 0, 1, 1, 1, 0)
ops.rigidDiaphragm(3, 100, 11, 12, 13, 14)

ops.uniaxialMaterial('Steel01', 1, 355.0e3, 2.0e8, 0.01)
ops.uniaxialMaterial('Elastic', 2, 2.0e8)
ops.section('Fiber', 1, '-GJ', 1.0e6)
ops.patch('rect', 1, 8, 8, -0.15, -0.15, 0.15, 0.15)
ops.beamIntegration('Lobatto', 1, 1, 5)
ops.geomTransf('PDelta', 1, 1.0, 0.0, 0.0)      # columns
ops.geomTransf('Linear', 2, 0.0, 0.0, 1.0)      # beams

for k, (a, b) in enumerate([(1, 11), (2, 12), (3, 13), (4, 14)]):
    ops.element('forceBeamColumn', 1 + k, a, b, 1, 1)
for k, (a, b) in enumerate([(11, 12), (13, 14), (11, 13), (12, 14)]):
    ops.element('elasticBeamColumn', 11 + k, a, b, 0.02, 2.0e8, 8.0e7, 1e-4, 2e-4, 2e-4, 2)
ops.element('Truss', 21, 1, 14, 0.001, 2)
ops.nDMaterial('ElasticIsotropic', 10, 3.0e7, 0.2)
ops.section('ElasticMembranePlateSection', 5, 3.0e7, 0.2, 0.2, 0.0)
ops.element('ShellMITC4', 31, 11, 12, 14, 13, 5)
ops.node(200, 0.0, 0.0, 0.0)
ops.fix(200, 1, 1, 1, 1, 1, 1)
ops.element('zeroLength', 41, 200, 1, '-mat', 2, 2, '-dir', 1, 2)
ops.equalDOF(11, 12, 3)

ops.timeSeries('Linear', 1)
ops.pattern('Plain', 1, 1)
for n in (11, 12, 13, 14):
    ops.load(n, 0.0, 0.0, -100.0, 0.0, 0.0, 0.0)

ops.recorder('Node', '-file', 'SHOULD_NOT_EXIST.out', '-time', '-node', 11, '-dof', 3, 'disp')
ops.constraints('Transformation')
ops.numberer('RCM')
ops.system('BandGeneral')
ops.test('NormDispIncr', 1e-8, 10)
ops.algorithm('Newton')
ops.integrator('LoadControl', 0.1)
ops.analysis('Static')
ok = ops.analyze(10)
ops.loadConst('-time', 0.0)
# defined after the first analysis: only visible in "skip" mode
ops.node(300, L, 0.0, 2 * H)
ops.element('elasticBeamColumn', 51, 12, 300, 0.02, 2.0e8, 8.0e7, 1e-4, 2e-4, 2e-4, 1)
