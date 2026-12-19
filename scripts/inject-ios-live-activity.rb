#!/usr/bin/env ruby
# frozen_string_literal: true

# 幂等注入脚本：在 `npx cap sync ios` 之后、`xcodebuild archive` 之前，
# 自动向 Capacitor iOS 工程注入：
#   1. 主 App Info.plist 的 NSSupportsLiveActivities = YES 与 UIBackgroundModes = ["audio"]；
#   2. MistakeBookLiveActivity（Widget Extension / Live Activity）Target（iOS 16.2+、Swift 6 兼容）；
#   3. 共享模型 CaptureActivityAttributes.swift 同时加入主 App 与 Extension 编译源，并校验插件镜像一致；
#   4. 链接 ActivityKit.framework 与 WidgetKit.framework，配置 Embed Foundation Extensions 嵌入 App.app/PlugIns/；
#   5. 严格同步主 App 与 Extension Target 的 MARKETING_VERSION、CURRENT_PROJECT_VERSION 及 Info.plist 版本号。

require 'fileutils'
require 'json'
require 'xcodeproj'

REPO_ROOT = File.expand_path('..', __dir__)
IOS_APP_ROOT = File.join(REPO_ROOT, 'ios', 'App')
XCODEPROJ_PATH = File.join(IOS_APP_ROOT, 'App.xcodeproj')
APP_INFO_PLIST_PATH = File.join(IOS_APP_ROOT, 'App', 'Info.plist')
WIDGET_SRC_DIR = File.join(REPO_ROOT, 'ios-widgets', 'MistakeBookLiveActivity')
WIDGET_DST_DIR = File.join(IOS_APP_ROOT, 'MistakeBookLiveActivity')
PLUGIN_MIRROR_ATTRS_PATH = File.join(
  REPO_ROOT,
  'plugins',
  'native-ios-kit',
  'ios',
  'Sources',
  'NativeIOSKitPlugin',
  'CaptureActivityAttributes.swift'
)

EXT_TARGET_NAME = 'MistakeBookLiveActivity'
EXT_DEPLOYMENT_TARGET = '16.2'

def resolve_versions
  raw_version = ENV['IOS_SHORT_VERSION'].to_s.strip
  full_version = ENV['APP_VERSION'].to_s.strip
  if full_version.empty?
    pkg = JSON.parse(File.read(File.join(REPO_ROOT, 'package.json')))
    full_version = pkg['version'].to_s.strip.sub(/\Av/i, '')
  end

  source_ver = raw_version.empty? ? full_version : raw_version
  m = source_ver.match(/\A(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?\z/)
  abort("::error::无法解析合法的 iOS 版本号：#{source_ver}") unless m

  major = m[1].to_i
  minor = m[2].to_i
  patch = m[3].to_i
  short_version = "#{major}.#{minor}.#{patch}"

  build_number = ENV['BUILD_NUMBER'].to_s.strip
  unless build_number.match?(/\A[1-9]\d*\z/)
    abort("::error::次版本或修订号超出 versionCode 编码上限 (< 100)：#{source_ver}") if minor >= 100 || patch >= 100
    full_match = full_version.match(/\A(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?\z/)
    base_code = major * 1_000_000 + minor * 10_000 + patch * 100
    if full_match && full_match[4]
      pre_release = full_match[4]
      stage = pre_release.split('.').first.to_s.downcase.sub(/\d+\z/, '')
      num_match = pre_release.scan(/\d+/).last
      seq = num_match ? num_match.to_i : 1
      base_offset, max_seq = case stage
                             when 'alpha' then [39, 20]
                             when 'beta' then [59, 20]
                             when 'rc' then [79, 20]
                             else [0, 39]
                             end
      if seq < 1 || seq > max_seq
        abort("::error::预发布阶段 #{stage.empty? ? 'snapshot' : stage} 序号越界（允许 1..#{max_seq}，实际 #{seq}）：#{full_version}")
      end
      code = base_code - 100 + base_offset + seq
      abort("::error::生成的 build_number 非法：#{code}") if code <= 0
      build_number = code.to_s
    else
      abort("::error::生成的 build_number 非法：#{base_code}") if base_code <= 0
      build_number = base_code.to_s
    end
  end

  [short_version, build_number]
end

def sync_shared_attributes_mirror!
  src_attrs = File.join(WIDGET_SRC_DIR, 'CaptureActivityAttributes.swift')
  abort("::error::缺少共享模型文件 #{src_attrs}") unless File.file?(src_attrs)

  if File.directory?(File.dirname(PLUGIN_MIRROR_ATTRS_PATH))
    src_bytes = File.binread(src_attrs)
    mirror_bytes = File.file?(PLUGIN_MIRROR_ATTRS_PATH) ? File.binread(PLUGIN_MIRROR_ATTRS_PATH) : nil
    if src_bytes != mirror_bytes
      File.binwrite(PLUGIN_MIRROR_ATTRS_PATH, src_bytes)
      puts "[inject-ios-live-activity] 已同步 CaptureActivityAttributes.swift 至 NativeIOSKitPlugin 镜像"
    end
  end
end

def update_main_app_info_plist!
  abort("::error::未找到主 App Info.plist：#{APP_INFO_PLIST_PATH}") unless File.file?(APP_INFO_PLIST_PATH)

  plist = Xcodeproj::Plist.read_from_path(APP_INFO_PLIST_PATH)
  plist['NSSupportsLiveActivities'] = true

  bg_modes = Array(plist['UIBackgroundModes']).map(&:to_s).reject(&:empty?)
  bg_modes << 'audio' unless bg_modes.include?('audio')
  plist['UIBackgroundModes'] = bg_modes

  Xcodeproj::Plist.write_to_path(plist, APP_INFO_PLIST_PATH)
  puts "[inject-ios-live-activity] 已写入主 App Info.plist: NSSupportsLiveActivities=YES, UIBackgroundModes=#{bg_modes.inspect}"
end

def stage_widget_extension_files!(app_version, build_number)
  required_files = %w[
    CaptureActivityAttributes.swift
    MistakeBookLiveActivityWidget.swift
    Info.plist
  ]
  required_files.each do |name|
    src = File.join(WIDGET_SRC_DIR, name)
    abort("::error::缺少 Widget Extension 源文件：#{src}") unless File.file?(src)
  end

  FileUtils.mkdir_p(WIDGET_DST_DIR)
  required_files.each do |name|
    FileUtils.cp(File.join(WIDGET_SRC_DIR, name), File.join(WIDGET_DST_DIR, name))
  end

  ext_plist_path = File.join(WIDGET_DST_DIR, 'Info.plist')
  ext_plist = Xcodeproj::Plist.read_from_path(ext_plist_path)
  ext_plist['CFBundleShortVersionString'] = app_version
  ext_plist['CFBundleVersion'] = build_number
  Xcodeproj::Plist.write_to_path(ext_plist, ext_plist_path)

  puts "[inject-ios-live-activity] 已同步 Widget Extension 源码与 Info.plist（版本 #{app_version} / build #{build_number}）"
end

def ensure_file_ref(group, filename)
  existing = group.files.find { |f| f.path == filename || File.basename(f.path.to_s) == filename }
  return existing if existing

  ref = group.new_file(filename)
  ref.source_tree = '<group>'
  ref
end

def ensure_source_in_target(target, file_ref)
  target_path = file_ref.real_path.to_s
  already = target.source_build_phase.files.any? do |bf|
    next false unless bf.file_ref

    bf.file_ref == file_ref || bf.file_ref.real_path.to_s == target_path
  end
  target.source_build_phase.add_file_reference(file_ref, true) unless already
end

def ensure_system_framework(project, target, framework_name)
  sdk_rel_path = "System/Library/Frameworks/#{framework_name}"
  fw_group = project.frameworks_group
  fw_ref = fw_group.files.find do |f|
    f.path == sdk_rel_path || File.basename(f.path.to_s) == framework_name
  end
  unless fw_ref
    fw_ref = fw_group.new_file(sdk_rel_path, :sdk_root)
    fw_ref.name = framework_name
  end

  already = target.frameworks_build_phase.files.any? do |bf|
    bf.file_ref && (bf.file_ref == fw_ref || File.basename(bf.file_ref.path.to_s) == framework_name)
  end
  target.frameworks_build_phase.add_file_reference(fw_ref, true) unless already
end

def resolve_main_bundle_id(app_target)
  app_target.build_configurations.each do |cfg|
    bid = cfg.build_settings['PRODUCT_BUNDLE_IDENTIFIER'].to_s.strip.gsub(/\A"|"\z/, '')
    return bid if !bid.empty? && !bid.include?('$(')
  end
  'com.local.mistakebook'
end

def inject_xcode_target!(app_version, build_number)
  abort("::error::未找到 Xcode 工程：#{XCODEPROJ_PATH}") unless File.directory?(XCODEPROJ_PATH)

  project = Xcodeproj::Project.open(XCODEPROJ_PATH)
  app_target = project.targets.find { |t| t.name == 'App' }
  abort('::error::未在 App.xcodeproj 中找到主 App Target') unless app_target

  main_bundle_id = resolve_main_bundle_id(app_target)
  ext_bundle_id = "#{main_bundle_id}.LiveActivity"

  # 同步主 App Target 版本号构建配置，确保与 Extension Target 严格一致
  app_target.build_configurations.each do |cfg|
    cfg.build_settings['MARKETING_VERSION'] = app_version
    cfg.build_settings['CURRENT_PROJECT_VERSION'] = build_number
  end

  # 创建或复用 MistakeBookLiveActivity 源码分组
  widget_group = project.main_group.children.find do |child|
    child.is_a?(Xcodeproj::Project::Object::PBXGroup) &&
      (child.name == EXT_TARGET_NAME || child.path == EXT_TARGET_NAME)
  end
  unless widget_group
    widget_group = project.main_group.new_group(EXT_TARGET_NAME, EXT_TARGET_NAME)
  end

  attrs_ref = ensure_file_ref(widget_group, 'CaptureActivityAttributes.swift')
  widget_ref = ensure_file_ref(widget_group, 'MistakeBookLiveActivityWidget.swift')
  ensure_file_ref(widget_group, 'Info.plist')

  # 创建或复用 MistakeBookLiveActivity Extension Target
  ext_target = project.targets.find { |t| t.name == EXT_TARGET_NAME }
  unless ext_target
    ext_target = project.new_target(:app_extension, EXT_TARGET_NAME, :ios, EXT_DEPLOYMENT_TARGET)
  end

  # 同步扩展源码文件
  ensure_source_in_target(ext_target, attrs_ref)
  ensure_source_in_target(ext_target, widget_ref)

  # 配置 Extension Target 编译设置（iOS 16.2+、Swift 6 兼容、归档必须 SKIP_INSTALL=YES）
  ext_target.build_configurations.each do |cfg|
    settings = cfg.build_settings
    settings['PRODUCT_NAME'] = '$(TARGET_NAME)'
    settings['PRODUCT_BUNDLE_IDENTIFIER'] = ext_bundle_id
    settings['INFOPLIST_FILE'] = "#{EXT_TARGET_NAME}/Info.plist"
    settings['GENERATE_INFOPLIST_FILE'] = 'NO'
    settings['IPHONEOS_DEPLOYMENT_TARGET'] = EXT_DEPLOYMENT_TARGET
    settings['TARGETED_DEVICE_FAMILY'] = '1,2'
    settings['SWIFT_VERSION'] = '6.0'
    settings['SWIFT_STRICT_CONCURRENCY'] = 'complete'
    settings['SWIFT_EMIT_LOC_STRINGS'] = 'YES'
    settings['MARKETING_VERSION'] = app_version
    settings['CURRENT_PROJECT_VERSION'] = build_number
    settings['SKIP_INSTALL'] = 'YES'
    settings['APPLICATION_EXTENSION_API_ONLY'] = 'YES'
    settings['LD_RUNPATH_SEARCH_PATHS'] = [
      '$(inherited)',
      '@executable_path/Frameworks',
      '@executable_path/../../Frameworks'
    ]
    settings['CODE_SIGN_STYLE'] = 'Automatic'
    settings['DEBUG_INFORMATION_FORMAT'] = cfg.name == 'Release' ? 'dwarf-with-dsym' : 'dwarf'
  end

  # 链接系统框架：ActivityKit、WidgetKit、SwiftUI
  %w[ActivityKit.framework WidgetKit.framework SwiftUI.framework].each do |fw|
    ensure_system_framework(project, ext_target, fw)
  end

  # 添加主 App 对 Extension Target 的构建依赖（幂等）
  unless app_target.dependencies.any? { |dep| dep.target == ext_target }
    app_target.add_dependency(ext_target)
  end

  # 配置 Embed Foundation Extensions Copy Files Phase（dst_subfolder_spec = '13' => PlugIns/）
  embed_phase = app_target.copy_files_build_phases.find do |phase|
    phase.name == 'Embed Foundation Extensions' || phase.dst_subfolder_spec.to_s == '13'
  end
  unless embed_phase
    embed_phase = app_target.new_copy_files_build_phase('Embed Foundation Extensions')
    embed_phase.dst_subfolder_spec = '13'
    embed_phase.dst_path = ''
  end

  ext_product_ref = ext_target.product_reference
  existing_embed_file = embed_phase.files.find { |bf| bf.file_ref == ext_product_ref }
  unless existing_embed_file
    build_file = embed_phase.add_file_reference(ext_product_ref, true)
    build_file.settings = { 'ATTRIBUTES' => ['RemoveHeadersOnCopy'] }
  end

  project.save
  puts "[inject-ios-live-activity] 已注入 #{EXT_TARGET_NAME} Target（Bundle ID: #{ext_bundle_id}，iOS #{EXT_DEPLOYMENT_TARGET}，版本 #{app_version} / #{build_number}）并嵌入 App.app/PlugIns/"
end

app_version, build_number = resolve_versions
sync_shared_attributes_mirror!
update_main_app_info_plist!
stage_widget_extension_files!(app_version, build_number)
inject_xcode_target!(app_version, build_number)
