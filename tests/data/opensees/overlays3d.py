# 3D model exercising what the viewer draws besides elements: supports,
# rigid links, joint offsets, moment releases, circular and offset fibre
# sections, nodal loads and a ground-motion pattern.
import openseespy.opensees as ops

ops.wipe()
ops.model('basic', '-ndm', 3, '-ndf', 6)
ops.node(1, 0.0, 0.0, 0.0)
ops.node(2, 0.0, 0.0, 3.0)
ops.node(3, 5.0, 0.0, 3.0)
ops.node(4, 5.0, 0.0, 0.0)
ops.node(5, 5.0, 0.0, 3.5)
ops.fix(1, 1, 1, 1, 1, 1, 1)
ops.fix(4, 1, 1, 1, 0, 0, 0)
ops.uniaxialMaterial('Elastic', 1, 3.0e7)
ops.section('Fiber', 1, '-GJ', 1.0e6)                       # circular column, d = 0.6
ops.patch('circ', 1, 12, 4, 0.0, 0.0, 0.0, 0.3, 0.0, 360.0)
ops.section('Fiber', 2, '-GJ', 1.0e6)                       # beam 0.6 deep x 0.3 wide, centre at y = -0.1
ops.patch('rect', 1, 6, 4, -0.4, -0.15, 0.2, 0.15)
ops.beamIntegration('Lobatto', 1, 1, 3)
ops.beamIntegration('Lobatto', 2, 2, 3)
ops.geomTransf('Linear', 1, 1.0, 0.0, 0.0)
ops.geomTransf('Linear', 2, 0.0, 0.0, 1.0, '-jntOffset', 0.2, 0.0, 0.0, -0.2, 0.0, 0.0)
ops.element('forceBeamColumn', 1, 1, 2, 1, 1)
ops.element('forceBeamColumn', 2, 4, 3, 1, 1)
ops.element('forceBeamColumn', 3, 2, 3, 2, 2)
ops.element('elasticBeamColumn', 4, 3, 5, 0.02, 2.0e8, 8.0e7, 1e-4, 2e-4, 2e-4, 1, '-releasez', 2)
ops.rigidLink('beam', 3, 5)
ops.timeSeries('Linear', 1)
ops.pattern('Plain', 1, 1)
ops.load(2, 10.0, 0.0, -50.0, 0.0, 0.0, 0.0)
ops.timeSeries('Constant', 2)
ops.pattern('UniformExcitation', 2, 1, '-accel', 2)
