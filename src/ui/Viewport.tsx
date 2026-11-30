/**
 * WebGL 视口（three.js）：旋转/缩放/平移视角，点选顶点或面。
 * 每次 mesh/selection 变化时从内核数据重建显示对象；
 * 邻接边线从面环重建，边界边（只接一个面）以青色高亮。
 */
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Mesh } from '../mesh/types';
import { Selection } from '../mesh/history';
import { buildEdgeMap } from '../mesh/validate';

export type PickMode = 'vertex' | 'face';

interface ViewportProps {
  mesh: Mesh;
  selection: Selection;
  mode: PickMode;
  fitSignal: number;
  onPick: (kind: PickMode, id: number, additive: boolean) => void;
  onClearSelection: () => void;
}

const COL_FACE = new THREE.Color('#7d88a3');
const COL_FACE_SEL = new THREE.Color('#f59e0b');
const COL_EDGE = new THREE.Color('#2b3245');
const COL_EDGE_BOUNDARY = new THREE.Color('#22d3ee');
const COL_VTX = new THREE.Color('#e8ecf5');
const COL_VTX_SEL = new THREE.Color('#ffb020');

/** 把面环投影到 2D（丢延伸最小轴）并用 earcut 三角化，返回三角形顶点索引。 */
function triangulate(loop: THREE.Vector3[]): number[] {
  const ext = [0, 1, 2].map((k) => {
    let mn = Infinity, mx = -Infinity;
    for (const p of loop) {
      const c = k === 0 ? p.x : k === 1 ? p.y : p.z;
      mn = Math.min(mn, c);
      mx = Math.max(mx, c);
    }
    return mx - mn;
  });
  const drop = ext[0] <= ext[1] && ext[0] <= ext[2] ? 0 : ext[1] <= ext[2] ? 1 : 2;
  const pts2 = loop.map((p) => new THREE.Vector2(drop === 0 ? p.y : p.x, drop === 2 ? p.y : p.z));
  return THREE.ShapeUtils.triangulateShape(pts2, []).flat();
}

export function Viewport({ mesh, selection, mode, fitSignal, onPick, onClearSelection }: ViewportProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const faceGroupRef = useRef<THREE.Group | null>(null);
  const pointsRef = useRef<THREE.Points | null>(null);
  const vidListRef = useRef<number[]>([]);
  const raycasterRef = useRef(new THREE.Raycaster());
  const meshRef = useRef(mesh);
  meshRef.current = mesh;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const onClearRef = useRef(onClearSelection);
  onClearRef.current = onClearSelection;

  // 初始化场景（一次）
  useEffect(() => {
    const mount = mountRef.current!;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#161a24');
    const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 100);
    camera.position.set(2.2, 1.6, 2.2);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    mount.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;

    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const dir = new THREE.DirectionalLight(0xffffff, 1.4);
    dir.position.set(3, 5, 4);
    scene.add(dir);
    const dir2 = new THREE.DirectionalLight(0x8899ff, 0.5);
    dir2.position.set(-3, -2, -4);
    scene.add(dir2);
    const grid = new THREE.GridHelper(4, 16, 0x39415a, 0x262c3d);
    grid.position.y = -0.75;
    scene.add(grid);
    scene.add(new THREE.AxesHelper(0.6));

    const faceGroup = new THREE.Group();
    scene.add(faceGroup);

    sceneRef.current = scene;
    cameraRef.current = camera;
    controlsRef.current = controls;
    faceGroupRef.current = faceGroup;

    // 自适应尺寸
    const resize = () => {
      const w = mount.clientWidth, h = mount.clientHeight;
      if (w === 0 || h === 0) return;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(mount);
    resize();

    // 渲染循环
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      controls.update();
      renderer.render(scene, camera);
    };
    tick();

    // 点选（区分拖拽与点击）
    let downPos: [number, number] | null = null;
    const onDown = (e: PointerEvent) => { downPos = [e.clientX, e.clientY]; };
    const onUp = (e: PointerEvent) => {
      if (!downPos) return;
      const moved = Math.hypot(e.clientX - downPos[0], e.clientY - downPos[1]);
      downPos = null;
      if (moved > 5) return; // 视为旋转拖拽
      const rect = renderer.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1,
      );
      const ray = raycasterRef.current;
      ray.setFromCamera(ndc, camera);
      ray.params.Points = { threshold: 0.045 };
      const additive = e.shiftKey || e.ctrlKey || e.metaKey;
      if (modeRef.current === 'vertex') {
        const pts = pointsRef.current;
        if (pts) {
          const hits = ray.intersectObject(pts);
          if (hits.length > 0 && hits[0].index !== undefined) {
            const vid = vidListRef.current[hits[0].index];
            if (vid !== undefined) { onPickRef.current('vertex', vid, additive); return; }
          }
        }
        onClearRef.current();
      } else {
        const hits = ray.intersectObjects(faceGroup.children, false);
        if (hits.length > 0) {
          const fid = (hits[0].object as THREE.Mesh).userData.faceId as number;
          onPickRef.current('face', fid, additive);
          return;
        }
        onClearRef.current();
      }
    };
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointerup', onUp);
      controls.dispose();
      renderer.dispose();
      mount.removeChild(renderer.domElement);
    };
  }, []);

  // 视角适配
  useEffect(() => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    const m = meshRef.current;
    const box = new THREE.Box3();
    for (const v of m.vertices.values()) box.expandByPoint(new THREE.Vector3(...v.p));
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.3);
    controls.target.copy(center);
    camera.position.copy(center).add(new THREE.Vector3(1, 0.75, 1).normalize().multiplyScalar(radius * 2.6));
    camera.near = radius / 100;
    camera.far = radius * 100;
    camera.updateProjectionMatrix();
    controls.update();
  }, [fitSignal]);

  // 网格/选择变化时重建显示对象
  useEffect(() => {
    const scene = sceneRef.current;
    const faceGroup = faceGroupRef.current;
    if (!scene || !faceGroup) return;

    // 清理旧对象
    faceGroup.clear();
    if (pointsRef.current) {
      scene.remove(pointsRef.current);
      pointsRef.current.geometry.dispose();
      (pointsRef.current.material as THREE.Material).dispose();
      pointsRef.current = null;
    }
    const oldEdges = scene.getObjectByName('edges');
    if (oldEdges) scene.remove(oldEdges);

    const selF = new Set(selection.faces);
    const selV = new Set(selection.vertices);

    // 面（每个面一个 Mesh，userData.faceId 供拾取）
    for (const f of mesh.faces.values()) {
      const pts = f.loop.map((id) => {
        const v = mesh.vertices.get(id)!;
        return new THREE.Vector3(...v.p);
      });
      const tris = triangulate(pts);
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      geo.setIndex(tris);
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({
        color: selF.has(f.id) ? COL_FACE_SEL : COL_FACE,
        flatShading: true,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const fm = new THREE.Mesh(geo, mat);
      fm.userData.faceId = f.id;
      faceGroup.add(fm);
    }

    // 边线：普通边深色，边界边青色
    const edgeMap = buildEdgeMap(mesh);
    const pos: number[] = [];
    const posB: number[] = [];
    for (const e of edgeMap.values()) {
      const a = mesh.vertices.get(e.a)!.p;
      const b = mesh.vertices.get(e.b)!.p;
      (e.uses.length === 1 ? posB : pos).push(...a, ...b);
    }
    const edgesGroup = new THREE.Group();
    edgesGroup.name = 'edges';
    const mkLines = (arr: number[], color: THREE.Color, lw: number) => {
      if (arr.length === 0) return;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      edgesGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, linewidth: lw })));
    };
    mkLines(pos, COL_EDGE, 1);
    mkLines(posB, COL_EDGE_BOUNDARY, 2);
    scene.add(edgesGroup);

    // 顶点云
    const vids = [...mesh.vertices.keys()];
    vidListRef.current = vids;
    const vpos = new Float32Array(vids.length * 3);
    const vcol = new Float32Array(vids.length * 3);
    vids.forEach((vid, i) => {
      const v = mesh.vertices.get(vid)!;
      vpos.set(v.p, i * 3);
      const c = selV.has(vid) ? COL_VTX_SEL : COL_VTX;
      vcol.set([c.r, c.g, c.b], i * 3);
    });
    const vgeo = new THREE.BufferGeometry();
    vgeo.setAttribute('position', new THREE.BufferAttribute(vpos, 3));
    vgeo.setAttribute('color', new THREE.BufferAttribute(vcol, 3));
    const vmat = new THREE.PointsMaterial({ size: 7, sizeAttenuation: false, vertexColors: true });
    const points = new THREE.Points(vgeo, vmat);
    scene.add(points);
    pointsRef.current = points;
  }, [mesh, selection]);

  return <div ref={mountRef} className="viewport" data-mode={mode} />;
}
