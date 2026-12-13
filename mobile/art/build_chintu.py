"""Build Chintu's editable puppet and mobile glTF. Run with Blender 4.2 -b -P this_file."""
from collections import defaultdict
from math import cos, sin, pi, radians, sqrt
from pathlib import Path
import math
import sys

import bpy
import bmesh
from mathutils import Euler, Quaternion, Vector

ROOT = Path(__file__).resolve().parents[2]
SOURCE = Path(__file__).resolve().parent
PUBLIC = ROOT / "mobile/review/character"
PUBLIC.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.fps = 24
scene.render.engine = "CYCLES"
scene.cycles.samples = 12
scene.view_settings.view_transform = "Standard"
scene.world = bpy.data.worlds.new("White studio")
scene.world.use_nodes = True
scene.world.node_tree.nodes["Background"].inputs[0].default_value = (1, 1, 1, 1)
scene.world.node_tree.nodes["Background"].inputs[1].default_value = 0.7

def srgb(channel):
    v = int(channel, 16) / 255
    return v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4

def material(name, hex_code, roughness=.65):
    rgb = tuple(srgb(hex_code[i:i + 2]) for i in (0, 2, 4))
    m = bpy.data.materials.new(name)
    m.diffuse_color = (*rgb, 1)
    m.use_nodes = True
    bsdf = m.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = (*rgb, 1)
    bsdf.inputs["Roughness"].default_value = roughness
    return m

colors = {
    "skin": "BB744B", "nose": "C57D53", "ear": "99553C", "lip": "8B4E36",
    "hair": "30231E", "curl": "41302A", "strand": "574236", "brow": "34241D",
    "ivory": "FFFAE9", "iris": "62402A", "ink": "251F23", "gold": "E6A52E",
    "collar": "CA8823", "stitch": "F4C666", "pants": "E4D4B8", "cuff": "CEBD9F",
    "shoe": "684132", "sole": "3D302C", "teal": "246B70", "darkteal": "194D51",
    "paper": "F9ECD2", "rule": "B8AC90", "red": "C66B4F", "steel": "A8B9B0",
    "screen": "223E45", "mint": "A0D5B3", "blue": "487EAE",
}
mats = {k: material(k, v, .34 if k in {"iris", "ink"} else .68) for k, v in colors.items()}

# Build one skinned mesh, sharing palette entries across the body and job props.
verts, faces, face_mats, smooth = [], [], [], []
weights = defaultdict(list)
palette = list(mats)
def shape(bone, mat, points, polygons, rounded=True):
    offset = len(verts)
    verts.extend(tuple(p) for p in points)
    weights[bone].extend(range(offset, len(verts)))
    faces.extend(tuple(offset + i for i in face) for face in polygons)
    face_mats.extend([palette.index(mat)] * len(polygons))
    smooth.extend([rounded] * len(polygons))

def loft(bone, mat, sections, sides=24):
    pts = []
    for z, x, y, rx, ry in sections:
        for j in range(sides):
            a = 2 * pi * j / sides
            pts.append((x + rx * cos(a), y + ry * sin(a), z))
    polys = [tuple(reversed(range(sides)))]
    for i in range(len(sections) - 1):
        for j in range(sides):
            a = i * sides + j
            b = i * sides + (j + 1) % sides
            polys.append((a, b, b + sides, a + sides))
    polys.append(tuple(range(len(pts) - sides, len(pts))))
    shape(bone, mat, pts, polys)

def ell(bone, mat, center, radii, rotation=(0, 0, 0), sides=20, rings=12):
    c = Vector(center)
    r = Euler(rotation).to_matrix()
    pts = [c + r @ Vector((0, 0, -radii[2]))]
    for k in range(1, rings):
        b = -pi / 2 + pi * k / rings
        for j in range(sides):
            a = 2 * pi * j / sides
            pts.append(c + r @ Vector((radii[0] * cos(b) * cos(a), radii[1] * cos(b) * sin(a), radii[2] * sin(b))))
    top = len(pts)
    pts.append(c + r @ Vector((0, 0, radii[2])))
    polys = []
    for j in range(sides):
        nxt = (j + 1) % sides
        polys.append((0, 1 + nxt, 1 + j))
        for k in range(rings - 2):
            a = 1 + k * sides + j
            b = 1 + k * sides + nxt
            polys.append((a, b, b + sides, a + sides))
        polys.append((top - sides + j, top - sides + nxt, top))
    shape(bone, mat, pts, polys)

def tube(bone, mat, points, radii, sides=10):
    points = list(map(Vector, points))
    coords, polys = [], []
    for i, p in enumerate(points):
        tangent = (points[min(len(points)-1, i + 1)] - points[max(0, i-1)]).normalized()
        axis = Vector((0, 1, 0)) if abs(tangent.y) < .92 else Vector((1, 0, 0))
        u = axis.cross(tangent).normalized()
        v = tangent.cross(u).normalized()
        radius = radii[i]
        rx, ry = (radius, radius) if isinstance(radius, (float, int)) else radius
        for j in range(sides):
            a = 2 * pi * j / sides
            coords.append(p + u * (cos(a) * rx) + v * (sin(a) * ry))
        if i:
            for j in range(sides):
                a = (i - 1) * sides + j
                b = (i - 1) * sides + (j + 1) % sides
                polys.append((a, b, b + sides, a + sides))
    polys += [tuple(reversed(range(sides))), tuple(range(len(coords)-sides, len(coords)))]
    shape(bone, mat, coords, polys)

def box(bone, mat, center, size, bevel=.009, rotation=(0, 0, 0)):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1)
    for v in bm.verts:
        v.co = Vector(tuple(v.co[i] * size[i] for i in range(3)))
    if bevel:
        bmesh.ops.bevel(bm, geom=list(bm.edges), offset=min(bevel, min(size)*.45), segments=2, affect="EDGES")
    bm.verts.index_update()
    mat_rot = Euler(rotation).to_matrix()
    points = [Vector(center) + mat_rot @ v.co for v in bm.verts]
    shape(bone, mat, points, [[v.index for v in f.verts] for f in bm.faces], False)
    bm.free()

rig_data = bpy.data.armatures.new("Chintu skeleton")
rig = bpy.data.objects.new("Chintu · performance rig", rig_data)
scene.collection.objects.link(rig)
bpy.context.view_layer.objects.active = rig
rig.select_set(True)
bpy.ops.object.mode_set(mode="EDIT")
pivots = {}
def joint(name, pos, parent=None):
    b = rig_data.edit_bones.new(name)
    b.head = pos
    b.tail = Vector(pos) + Vector((0, 0, .075))
    if parent:
        b.parent = rig_data.edit_bones[parent]
    pivots[name] = Vector(pos)

joint("Root", (0, 0, 0))
joint("Hips", (0, 0, .88), "Root")
joint("Chest", (0, 0, 1.05), "Hips")
joint("Head", (0, 0, 1.63), "Chest")
for i, suffix in [(-1, "R"), (1, "L")]:
    joint("Eye."+suffix, (i*.109,-.209,1.984), "Head")
    for name, xy, z, parent in [
        ("Arm", (.228, .005), 1.448, "Chest"),
        ("Elbow", (.315, .005), 1.175, "Arm"),
        ("Hand", (.342, -.012), .903, "Elbow"),
        ("Thigh", (.122, .012), .882, "Hips"),
        ("Shin", (.127, -.004), .503, "Thigh"),
        ("Foot", (.132, .002), .131, "Shin"),
    ]:
        joint(name + "." + suffix, (i * xy[0], xy[1], z), parent if parent in {"Chest","Hips"} else parent+"."+suffix)
for name, pivot in [
    ("Phone", (-.30,-.10,1.93)), ("Ledger", (0,-.36,1.29)), ("Brush", (-.39,-.31,1.33)),
    ("Palette", (.30,-.25,1.17)), ("Desk", (0,-.46,.95)), ("Laptop", (0,-.45,.975)),
    ("Canvas", (-.45,-.55,1.36)), ("Clipboard", (.12,-.31,1.26)), ("Pen", (-.15,-.40,1.28)),
]:
    joint(name,pivot,"Root")
bpy.ops.object.mode_set(mode="OBJECT")

# Profiled head and tailored kurta, based on Chintu's classified illustrations.
loft("Head","skin",[(1.60,0,-.023,.07,.087),(1.638,0,-.043,.14,.143),(1.70,0,-.043,.197,.185),
    (1.81,0,-.018,.249,.216),(1.96,0,.002,.265,.229),(2.09,0,.012,.257,.224),
    (2.19,0,.019,.229,.199),(2.25,0,.02,.164,.157),(2.28,0,.022,.07,.072)],36)
ell("Chest","skin",(0,.013,1.592),(.103,.107,.153))
for i,suf in [(-1,"R"),(1,"L")]:
    ell("Head","skin",(i*.257,.002,1.893),(.060,.045,.085),(0,i*.15,0))
    ell("Head","ear",(i*.28,-.033,1.896),(.029,.012,.047),(0,i*.16,0))
    ell("Head","nose",(i*.269,-.04,1.885),(.016,.013,.019))
    x=i*.109
    eye="Eye."+suf
    ell(eye,"ivory",(x,-.203,1.984),(.075,.038,.064),(0,i*.09,i*.16))
    ell(eye,"iris",(x-i*.003,-.235,1.981),(.035,.015,.042))
    ell(eye,"ink",(x-i*.003,-.247,1.983),(.022,.008,.029))
    ell(eye,"ivory",(x-.010,-.254,1.997),(.009,.004,.010),sides=10,rings=6)
    tube("Head","brow",[(i*.042,-.217,2.067),(i*.082,-.22,2.084),(i*.126,-.207,2.09),(i*.161,-.185,2.082),(i*.18,-.167,2.072)],
        [.009,.020,.021,.013,.003])
    tube(eye,"ear",[(i*.044,-.223,1.993),(i*.072,-.237,2.023),(i*.118,-.24,2.044),(i*.157,-.219,2.023),(i*.179,-.198,2.004)],
        [.002,.005,.006,.004,.001],8)
    tube("Head","hair",[(0,-.252,1.836),(i*.027,-.257,1.848),(i*.068,-.249,1.848),
        (i*.099,-.23,1.841),(i*.125,-.207,1.851),(i*.136,-.195,1.866)],
        [(.006,.010),(.019,.015),(.020,.018),(.014,.012),(.009,.008),.002],12)
ell("Head","nose",(0,-.218,1.937),(.041,.046,.089),(-.15,0,0))
ell("Head","nose",(0,-.251,1.90),(.065,.049,.044))
for i in (-1,1):
    ell("Head","skin",(i*.046,-.234,1.894),(.030,.032,.022))
tube("Head","lip",[(-.092,-.21,1.806),(-.063,-.234,1.799),(-.01,-.242,1.791),(.042,-.237,1.797),(.081,-.218,1.81)],
    [.002,.004,.006,.005,.002],8)
# Sculpted hair cap cut along the forehead, with overlapping swept locks.
hair_pts, hair_faces = [], []
steps = 40
for k in range(12):
    u=k/11
    for j in range(steps):
        a=2*pi*j/steps
        front=max(0,-sin(a))
        lower=1.88+.242*front**1.6
        phi=math.acos(max(-1,min(1,(lower-2.067)/.246))) * (1-u*.998)
        hair_pts.append((.279*sin(phi)*cos(a),.019+.245*sin(phi)*sin(a),2.067+.246*cos(phi)))
        if k:
            p=(k-1)*steps+j
            q=(k-1)*steps+(j+1)%steps
            hair_faces.append((p,q,q+steps,p+steps))
shape("Head","hair",hair_pts,hair_faces)
for i in (-1,1):
    ell("Head","hair",(i*.237,-.082,1.991),(.038,.058,.112),(i*.14,i*.12,0))
locks=[
    [(-.241,-.09,2.082),(-.231,-.162,2.144),(-.169,-.204,2.20),(-.072,-.217,2.234),(.032,-.191,2.277),(.062,-.118,2.302)],
    [(-.233,-.035,2.14),(-.204,-.115,2.237),(-.122,-.161,2.281),(-.012,-.149,2.292),(.087,-.107,2.313),(.113,-.036,2.299)],
    [(-.191,.076,2.22),(-.18,-.008,2.276),(-.10,-.06,2.303),(.015,-.048,2.315),(.101,-.02,2.306),(.134,.048,2.274)],
    [(.034,-.153,2.274),(.095,-.178,2.28),(.161,-.166,2.258),(.204,-.131,2.208),(.234,-.095,2.149),(.248,-.069,2.088)],
    [(.083,-.068,2.30),(.146,-.09,2.287),(.209,-.064,2.246),(.243,-.021,2.193),(.251,.027,2.158)],
]
for j,path in enumerate(locks):
    rr=[.017,.044,.049,.047,.032,.008] if len(path)==6 else [.014,.040,.044,.035,.006]
    tube("Head","hair" if j%2 else "curl",path,rr,14)
    ridge=[(x,y-.018,z+.029) for x,y,z in path]
    tube("Head","strand",ridge,[.001]+[.004]*(len(path)-2)+[.001],6)
loft("Chest","gold",[(.80,0,.007,.242,.163),(.813,0,.003,.249,.168),(.884,0,0,.247,.166),
    (1.08,0,0,.202,.151),(1.27,0,.003,.218,.164),(1.404,0,.007,.246,.164),
    (1.456,0,.009,.219,.138),(1.49,0,.009,.15,.112),(1.507,0,.009,.101,.095)],30)
loft("Chest","collar",[(1.491,0,.01,.112,.112),(1.547,0,.01,.113,.106),(1.555,0,.01,.105,.102)],24)
box("Chest","collar",(0,-.157,1.36),(.038,.018,.247))
for z,y in [(1.465,-.15),(1.395,-.165),(1.324,-.167),(1.254,-.166)]:
    ell("Chest","stitch",(0,y-.012,z),(.010,.005,.010),sides=10,rings=6)
box("Chest","gold",(.126,-.138,1.29),(.099,.018,.110),.018,(0,-.035,-.38))
tube("Chest","collar",[(.077,-.164,1.338),(.124,-.154,1.34),(.169,-.136,1.34)],[.003,.004,.003],8)
box("Chest","darkteal",(.145,-.143,1.36),(.011,.012,.057),.005,(0,.05,-.2))
for s,suf in [(-1,"R"),(1,"L")]:
    a,e,h = ["%s.%s"%(part,suf) for part in ("Arm","Elbow","Hand")]
    t,k,f = ["%s.%s"%(part,suf) for part in ("Thigh","Shin","Foot")]
    ell(a,"gold",(s*.229,.005,1.413),(.105,.111,.111))
    loft(a,"gold",[(1.177,s*.313,.006,.082,.084),(1.21,s*.31,.005,.09,.093),
        (1.32,s*.278,.006,.105,.106),(1.404,s*.247,.005,.103,.109),(1.451,s*.221,.005,.084,.091)])
    loft(a,"collar",[(1.15,s*.322,.005,.076,.079),(1.162,s*.321,.005,.089,.089),
        (1.198,s*.31,.005,.093,.093),(1.212,s*.309,.005,.083,.085)])
    ell(e,"skin",(s*.316,.005,1.168),(.073,.074,.074))
    loft(e,"skin",[(.892,s*.342,-.012,.046,.045),(.928,s*.34,-.011,.048,.05),
        (1.047,s*.332,-.003,.067,.069),(1.128,s*.317,.003,.073,.074),(1.177,s*.314,.005,.071,.070)])
    ell(h,"skin",(s*.345,-.014,.856),(.048,.048,.066),(0,s*.06,0))
    for n in range(4):
        y=-.042+n*.019
        z=.813+(abs(n-1.4))*.009
        ell(h,"skin",(s*(.346+.004*cos(n)),y,z),(.021,.013,.039-.004*abs(n-1)),(0,s*.06,0),12,8)
    ell(h,"nose",(s*.307,-.043,.853),(.020,.022,.044),(.44,s*.19,0),12,8)
    loft(t,"pants",[(.475,s*.128,-.004,.093,.093),(.56,s*.129,0,.107,.108),
        (.73,s*.12,.009,.127,.13),(.87,s*.119,.012,.138,.136),(.91,s*.119,.01,.124,.118)])
    ell(k,"pants",(s*.127,-.004,.502),(.095,.093,.087))
    loft(k,"pants",[(.142,s*.132,.009,.057,.062),(.20,s*.131,.009,.067,.076),(.33,s*.132,.010,.088,.090),
        (.44,s*.127,.001,.094,.092),(.52,s*.127,-.003,.091,.09)])
    loft(k,"cuff",[(.122,s*.132,.006,.059,.060),(.145,s*.132,.006,.066,.066),(.172,s*.131,.006,.063,.065)])
    ell(f,"sole",(s*.134,-.060,.042),(.09,.155,.030))
    ell(f,"shoe",(s*.134,-.058,.078),(.09,.149,.059))
    ell(f,"shoe",(s*.133,.004,.111),(.078,.087,.070))
    tube(f,"cuff",[(s*.084,-.113,.105),(s*.101,-.122,.119),(s*.135,-.125,.125),(s*.164,-.12,.12),(s*.184,-.112,.104)],
        [.002,.003,.003,.003,.002],7)

# Props are on their own bones. Each job activates only its own set.
box("Phone","ink",(-.302,-.060,1.922),(.042,.112,.213),.017,(.11,-.18,-.07))
box("Phone","darkteal",(-.326,-.061,1.922),(.009,.097,.194),.012,(.11,-.18,-.07))
ell("Phone","steel",(-.338,-.073,1.986),(.005,.014,.014),sides=10,rings=6)

# The book opens like two gently tilted pages. Ink lines and a bookmark stay on the page surface.
for s in (-1,1):
    ang=s*.15
    def pagepos(x,y,top=0):
        return (s*x, -.35+y, 1.257+x*.15+top+y*.32)
    for mat,depth,zz in [("teal",.023,-.017),("paper",.025,0)]:
        box("Ledger",mat,pagepos(.105,0,zz),(.215,.235,depth),.011,(.31,-ang,0))
    for i in range(5):
        p=pagepos(.102,-.072+i*.033,.019)
        box("Ledger","rule",p,(.135 if i%3 else .103,.004,.003),.001,(.31,-ang,0))
box("Ledger","red",(.150,-.456,1.255),(.02,.061,.006),.002,(.31,-.15,0))
tube("Brush","shoe",[(-.369,-.284,1.268),(-.438,-.354,1.358),(-.506,-.415,1.446)],[.008,.012,.011])
tube("Brush","steel",[(-.506,-.415,1.446),(-.524,-.43,1.472)],[.014,.016])
tube("Brush","teal",[(-.524,-.43,1.472),(-.537,-.440,1.488),(-.553,-.45,1.507)],[.015,.015,.002])
ell("Palette","shoe",(.293,-.283,1.177),(.114,.096,.018),(.18,-.14,0))
for x,y,mat in [(-.07,0,"teal"),(-.04,-.051,"red"),(.011,-.059,"gold"),(.061,-.03,"blue")]:
    ell("Palette",mat,(.293+x,-.283+y,1.196+y*.18+x*.14),(.021,.017,.009),sides=12,rings=7)
canvas_euler=(.10,0,.71)
canvas_basis=Euler(canvas_euler).to_matrix()
def canvas_point(x,y,z):
    return vec_canvas+canvas_basis@Vector((x,y,z))
vec_canvas=Vector((-.615,-.433,1.432))
box("Canvas","shoe",vec_canvas,(.302,.040,.351),.010,canvas_euler)
box("Canvas","paper",canvas_point(0,-.021,0),(.285,.012,.337),.007,canvas_euler)
ell("Canvas","gold",canvas_point(-.067,-.030,.074),(.026,.005,.026),canvas_euler,14,8)
for pattern,col in [
    ([(-.110,-.082),(-.067,-.038),(-.023,.034),(.012,-.013),(.038,-.054)],"teal"),
    ([(.017,-.044),(.057,.008),(.090,-.023),(.116,-.066)],"mint"),
    ([(-.108,-.097),(-.035,-.096),(.041,-.100),(.111,-.094)],"blue"),
]:
    tube("Canvas",col,[canvas_point(x,-.031,z) for x,z in pattern],
        [.002]+[.009]*(len(pattern)-2)+[.002],8)
for s in (-1,1):
    tube("Canvas","shoe",[canvas_point(s*.134,0,-1.41),canvas_point(s*.090,.019,.063)],[.012,.014])
box("Canvas","shoe",canvas_point(0,-.016,-.182),(.333,.063,.018),.006,canvas_euler)
box("Desk","teal",(0,-.47,.929),(.78,.372,.036),.013)
for x in [-.31,.31]:
    for y in [-.60,-.335]:
        tube("Desk","darkteal",[(x*1.08,y,.018),(x,y,.922)],[.014,.020])
box("Laptop","steel",(0,-.46,.959),(.48,.23,.022),.012)
box("Laptop","ink",(0,-.442,.972),(.393,.122,.007),.004)
for row in range(4):
    for col in range(11):
        box("Laptop","steel",((col-5)*.033,-.478+row*.026,.979),(.025,.017,.007),.002)
box("Laptop","darkteal",(0,-.577,1.098),(.48,.026,.275),.015,(.18,0,0))
box("Laptop","screen",(0,-.558,1.093),(.439,.008,.235),.006,(.18,0,0))
for n in range(6):
    width=[.12,.22,.16,.08,.20,.12][n]
    z=1.17-n*.026
    box("Laptop","mint" if n%3 else "gold",(-.182+width/2+(.024 if n in (1,2,4) else 0),
        -.549-(z-1.093)*.181,z),(width,.005,.007),.002,(.18,0,0))
# Emblem on the lid, recognizable in frontal camera view.
ell("Laptop","mint",(0,-.596,1.09),(.031,.005,.030),(.18,0,0),sides=14,rings=8)
box("Clipboard","shoe",(.086,-.365,1.247),(.244,.235,.019),.015,(.39,.06,-.10))
box("Clipboard","paper",(.086,-.367,1.259),(.221,.205,.007),.007,(.39,.06,-.10))
for n in range(4):
    y=-.421+n*.036
    box("Clipboard","rule",(.077,y,1.264+(y+.365)*.42),(.15,.004,.004),.001,(.39,.06,-.10))
box("Clipboard","steel",(.098,-.27,1.307),(.076,.021,.009),.003,(.39,.06,-.1))
tube("Pen","blue",[(-.119,-.374,1.347),(-.071,-.407,1.256)],[.008,.008])
tube("Pen","steel",[(-.071,-.407,1.256),(-.063,-.412,1.241)],[.008,.001])

mesh=bpy.data.meshes.new("Chintu character and activity props")
mesh.from_pydata(verts, [], faces)
mesh.update()
character=bpy.data.objects.new("Chintu · skinned character",mesh)
scene.collection.objects.link(character)
for name in palette:
    mesh.materials.append(mats[name])
for idx, poly in enumerate(mesh.polygons):
    poly.material_index=face_mats[idx]
    poly.use_smooth=smooth[idx]
for bone,indices in weights.items():
    character.vertex_groups.new(name=bone).add(indices,1.0,"REPLACE")
character.parent=rig
mod=character.modifiers.new("Skeleton","ARMATURE")
mod.object=rig
mesh.validate()

props={"Phone","Ledger","Brush","Palette","Desk","Laptop","Canvas","Clipboard","Pen"}
jobs={
    "Idle":(3,()), "Wave":(2.5,()), "Walk":(1.3333,()), "Think":(3,()),
    "Call":(3,("Phone",)), "ReadLedger":(3.5,("Ledger",)),
    "Paint":(2.5,("Brush","Palette","Canvas")), "Code":(2,("Desk","Laptop")),
    "Write":(2.5,("Clipboard","Pen")), "Listen":(3,()), "Present":(3,()), "Celebrate":(2,()),
}
def vec(x,y,z):
    return Vector((x,y,z))
axis_z=vec(0,0,1)
rest_basis=rig_data.bones["Root"].matrix_local.to_quaternion()
inv_basis=rest_basis.inverted()
identity=Quaternion()
last_orientation={}
def orient(bone,quat,frame):
    p=rig.pose.bones[bone]
    q=inv_basis @ quat @ rest_basis
    if bone in last_orientation: q.make_compatible(last_orientation[bone])
    last_orientation[bone]=q.copy()
    p.rotation_quaternion=q
    p.keyframe_insert("rotation_quaternion", frame=frame, group=bone)
def rotation(bone, xyz, frame):
    orient(bone,Euler(tuple(radians(a) for a in xyz)).to_quaternion(),frame)
def move(bone,offset,frame):
    p=rig.pose.bones[bone]
    p.location=inv_basis @ Vector(offset)
    p.keyframe_insert("location",frame=frame,group=bone)
def arm(s,suf,target,frame,hand_angles=(0,0,0),pole=None):
    a,b,c=(pivots[n+"."+suf] for n in ("Arm","Elbow","Hand"))
    p=Vector(target)
    axis=(p-a).normalized()
    l1=(b-a).length
    l2=(c-b).length
    length=max(.036,min((p-a).length,l1+l2-.0001))
    longitudinal=(l1*l1-l2*l2+length*length)/(2*length)
    bend=Vector(pole if pole is not None else (s*.70,.21,-.75))
    orthogonal=(bend-axis*axis.dot(bend)).normalized()
    elbow=a+axis*longitudinal+orthogonal*sqrt(max(0,l1*l1-longitudinal*longitudinal))
    end=a+axis*length
    upper=(b-a).rotation_difference(elbow-a)
    lower=(c-b).rotation_difference(end-elbow)
    orient("Arm."+suf, upper,frame)
    orient("Elbow."+suf, upper.inverted() @ lower,frame)
    hand=Euler(tuple(radians(d) for d in hand_angles)).to_quaternion()
    orient("Hand."+suf,lower.inverted()@hand,frame)

for job,(seconds,visible) in jobs.items():
    action=bpy.data.actions.new(job)
    action.use_fake_user=True
    rig.animation_data_create().action=action
    frames=round(seconds*24)
    last_orientation.clear()
    for p in rig.pose.bones:
        p.location=(0,0,0)
        p.rotation_quaternion=identity
        p.scale=(1,1,1)
    for prop in props:
        p=rig.pose.bones[prop]
        p.scale=(1,1,1) if prop in visible else (.00001,)*3
        p.keyframe_insert("scale",frame=1,group=prop)
    for eye in ("Eye.R", "Eye.L"):
        p=rig.pose.bones[eye]
        middle=round(frames*.62)
        for frame,width in [(1,1),(middle-2,1),(middle,.03),(middle+3,1),(frames+1,1)]:
            p.scale=(1,width,1)
            p.keyframe_insert("scale",frame=frame,group=eye)
    for k in range(17):
        time=k*2*pi/16
        f=1+frames*k/16
        w,v,h=sin(time),cos(time),sin(2*time)
        bob=.007*(1-v)
        shift=.007*w
        head=(1.5*w,-1.5*w,2*w)
        chest=(0,0,0)
        hands=[(-.341,-.040+.008*v,.922+bob),(.344,-.039,.924)]
        wrist=[(0,0,0),(0,0,0)]
        if job=="Wave":
            hands[0]=(-.345-.046*w,-.156,1.76+.022*v)
            wrist[0]=(161,8+24*w,12)
            head=(1.2*w,4+2*w,3*w)
        elif job=="Walk":
            bob=.035*(1-cos(2*time))*.5
            shift=.023*v
            head=(1.5*h,-1.6*w,2.5*w)
            hands=[(-.34,-.012+.135*w,.937),(.34,-.012-.135*w,.937)]
            chest=(2,0,4*w)
        elif job=="Think":
            hands=[(-.083,-.234,1.59+.012*v),(.038,-.197,1.19)]
            wrist=[(148,28,0),(85,-68,0)]
            head=(-6+1.8*v,-8+1.5*w,-10+4*w)
        elif job=="Call":
            hands=[(-.329,-.093,1.851),(.276+.05*w,-.195,1.15+.04*v)]
            wrist=[(158,8,0),(85,-24,0)]
            head=(1.7*w,-3,1.7*h)
            shift=0
            bob=0
        elif job=="ReadLedger":
            hands=[(-.108+.053*w,-.284+.012*v,1.335+.008*v),(.205,-.273,1.278)]
            wrist=[(-43,-22+7*w,0),(90,20,0)]
            head=(16+1.5*v,-2,7*w)
            bob=shift=0
        elif job=="Paint":
            hands=[(-.375+.027*w,-.276,1.299+.019*h),(.274,-.242,1.193)]
            wrist=[(110,-17,0),(90,0,0)]
            head=(8+3*w,-4,-22+4*w)
            move("Brush",(.027*w,0,.019*h),f)
            bob=shift=0
        elif job=="Code":
            hands=[(-.13,-.366,.995+.010*h),(.102,-.382,.994-.010*h)]
            wrist=[(-91,2,0),(-91,-2,0)]
            head=(16+2*w,1.1*v,3*w)
            bob=shift=0
        elif job=="Write":
            hands=[(-.114+.018*w,-.345,1.298+.006*h),(.181,-.31,1.257)]
            wrist=[(93,12,0),(85,18,0)]
            head=(17+2*w,5,6+2*w)
            move("Pen",(.018*w,0,.006*h),f)
            bob=shift=0
        elif job=="Listen":
            hands[1]=(.31,-.109,1.814)
            wrist[1]=(162,-12,0)
            head=(-2+4*h,9+2*v,-10+3*w)
        elif job=="Present":
            hands=[(-.406-.08*v,-.115,1.365+.06*w),(.096,-.194,1.315+.016*v)]
            wrist=[(99,32,0),(91,-27,0)]
            head=(1.5*w,-4,-10+7*w)
        elif job=="Celebrate":
            hands=[(-.426,-.079,1.721+.094*v),(.408,-.086,1.728+.094*v)]
            wrist=[(172,5,0),(171,-5,0)]
            bob=.084*max(0,v)**2
            head=(-4+4*v,3*w,3*w)
        rotation("Root",(0,0,24+4*w if job=="Walk" else 0),f)
        move("Hips",(shift,0,bob),f)
        rotation("Chest",chest,f)
        rotation("Head",head,f)
        for j,(s,suf) in enumerate([(-1,"R"),(1,"L")]):
            arm(s,suf,hands[j],f,wrist[j])
            thigh,knee,ankle=0,0,0
            if job=="Walk":
                thigh=-s*22*w
                knee=27*max(0,-s*v)
                ankle=-thigh*.48-knee*.75
            elif job=="Celebrate":
                thigh=-7*(1-v)
                knee=14*(1-v)
                ankle=-7*(1-v)
            rotation("Thigh."+suf,(thigh,0,0),f)
            rotation("Shin."+suf,(knee,0,0),f)
            rotation("Foot."+suf,(ankle,0,0),f)
    for curve in action.fcurves:
        for key in curve.keyframe_points:
            key.interpolation="LINEAR"
    action.use_frame_range=True
    action.frame_start=1
    action.frame_end=frames+1

def select_job(name, frame=1):
    for p in rig.pose.bones:
        p.location=(0,0,0)
        p.rotation_quaternion=identity
        p.scale=(1,1,1)
    rig.animation_data.action=bpy.data.actions[name]
    scene.frame_start=1
    scene.frame_end=round(jobs[name][0]*24)+1
    scene.frame_set(frame)

select_job("Idle")
rig.show_in_front=True
rig.data.display_type="STICK"
rig.select_set(True)
character.select_set(True)
bpy.ops.export_scene.gltf(filepath=str(PUBLIC/"chintu.glb"), export_format="GLB",use_selection=True,
    export_cameras=False,export_lights=False,export_animations=True,export_animation_mode="ACTIONS",
    export_anim_single_armature=True,export_frame_step=2,export_anim_slide_to_zero=True,
    export_optimize_animation_keep_anim_armature=False,export_yup=True,export_texcoords=False,
    export_materials="EXPORT",export_skins=True)

def look(obj,target):
    obj.rotation_euler=(Vector(target)-obj.location).to_track_quat("-Z","Y").to_euler()
def area(name,loc,energy,size):
    data=bpy.data.lights.new(name,"AREA")
    data.energy=energy
    data.shape="DISK"
    data.size=size
    obj=bpy.data.objects.new(name,data)
    scene.collection.objects.link(obj)
    obj.location=loc
    look(obj,(0,0,1.2))
area("Softbox",(-3,-4,5),250,4)
area("Fill",(3,-2,3),100,3)
area("Rim",(1,2,4),180,3)
cam_data=bpy.data.cameras.new("Portrait camera")
cam=bpy.data.objects.new("Portrait camera",cam_data)
scene.collection.objects.link(cam)
cam.location=(-1.33,-4.8,2.22)
look(cam,(0,-.05,1.18))
cam_data.type="ORTHO"
cam_data.ortho_scale=2.83
scene.camera=cam
scene.render.resolution_x=420
scene.render.resolution_y=420
scene.render.resolution_percentage=100
scene.render.film_transparent=True
scene.use_nodes=True
nodes=scene.node_tree.nodes
nodes.clear()
render=nodes.new("CompositorNodeRLayers")
over=nodes.new("CompositorNodeAlphaOver")
over.inputs[1].default_value=(1,1,1,1)
output=nodes.new("CompositorNodeComposite")
scene.node_tree.links.new(render.outputs["Image"],over.inputs[2])
scene.node_tree.links.new(over.outputs["Image"],output.inputs["Image"])
bpy.context.preferences.filepaths.save_version=0
bpy.ops.wm.save_as_mainfile(filepath=str(SOURCE/"chintu.blend"), compress=True)
if "--stills" in sys.argv:
    scene.render.image_settings.color_mode="RGB"
    for name in jobs:
        select_job(name, 1+round(jobs[name][0]*24*.28))
        scene.render.filepath=str(PUBLIC/(name+".png"))
        bpy.ops.render.render(write_still=True)
