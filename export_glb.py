import bpy
import os

# 输出目录
out_dir = "I:/Keqing/models"
os.makedirs(out_dir, exist_ok=True)

# 打印场景概况，便于排查
print("=== SCENE INFO ===")
print("objects:", len(bpy.data.objects))
print("meshes:", len(bpy.data.meshes))
print("armatures:", len(bpy.data.armatures))
print("materials:", len(bpy.data.materials))
print("images:", len(bpy.data.images))
print("actions:", len(bpy.data.actions))

# 导出 glTF (GLB 二进制格式，单文件，方便 Three.js 加载)
try:
    bpy.ops.export_scene.gltf(
        filepath=out_dir + "/keqing.glb",
        export_format='GLB',
        export_animations=True,
        export_materials='EXPORT',
        export_extras=True,
        export_yup=True,
        export_apply=False,
    )
    print("GLB_EXPORT_DONE")
except Exception as e:
    print("GLB_EXPORT_FAILED:", repr(e))
