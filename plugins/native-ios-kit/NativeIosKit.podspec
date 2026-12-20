require 'json'

package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'NativeIosKit'
  s.version = package['version']
  s.summary = package['description']
  s.license = 'MIT'
  s.homepage = 'https://github.com/HuangRichy/mistake-book'
  s.author = 'HuangRichy'
  s.source = { :git => 'https://github.com/HuangRichy/mistake-book.git', :tag => s.version.to_s }
  s.source_files = 'ios/Sources/NativeIOSKitPlugin/**/*.{swift,h,m,c,cc,mm,cpp}'
  s.ios.deployment_target = '15.0'
  s.dependency 'Capacitor'
  s.swift_version = '5.9'

  s.frameworks = ['Security', 'CoreFoundation', 'AVFoundation', 'UserNotifications', 'UniformTypeIdentifiers', 'PDFKit', 'Vision', 'PhotosUI']
  s.weak_frameworks = ['ActivityKit']
  s.libraries = ['resolv']

  xcframework_path = File.join(__dir__, 'ios/Frameworks/MistakeBookSigner.xcframework')
  if File.exist?(xcframework_path)
    s.vendored_frameworks = 'ios/Frameworks/MistakeBookSigner.xcframework'
    s.pod_target_xcconfig = {
      'SWIFT_ACTIVE_COMPILATION_CONDITIONS' => '$(inherited) REQUIRE_RUST_SIGNER'
    }
  elsif ENV['REQUIRE_RUST_SIGNER'] == '1'
    raise "REQUIRE_RUST_SIGNER=1 is set, but #{xcframework_path} does not exist. Build MistakeBookSigner.xcframework before running pod install."
  end
end
