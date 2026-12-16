# The app stays in development mode so edits reload. Nothing is added to
# its tracked initializers and its normal bin/dev setup is unchanged.
require File.expand_path("config/application", Dir.pwd)

host = ENV.fetch("FIRSTDRAFT_PREVIEW_HOST")
abort unless Rails.env.development? && host.match?(/\Ap-[0-9a-f]{32}\.firstdraft\.build\z/)

Rails.application.config.before_initialize do |app|
  app.config.hosts = [host]
  app.config.session_store :cookie_store, key: "__Host-app-session",
    secure: true, httponly: true, path: "/", same_site: :lax
  app.config.consider_all_requests_local = false
  app.config.action_view.annotate_rendered_view_with_filenames = false
  app.config.middleware.delete WebConsole::Middleware if defined?(WebConsole::Middleware)
  app.config.action_cable.allowed_request_origins = ["https://#{host}"]
  app.config.active_storage.service = :local if defined?(ActiveStorage::Engine)
  app.config.action_mailer.show_previews = false
  app.config.action_mailer.delivery_method = :test
  app.config.action_mailer.default_url_options = {host:, protocol: "https"}
end

require File.expand_path("config/environment", Dir.pwd)
abort if Rails.application.config.consider_all_requests_local
abort if Rails.application.middleware.any? { |entry| entry.klass.name == "WebConsole::Middleware" }
abort unless ActionMailer::Base.delivery_method == :test
if defined?(ActiveStorage::Engine)
  storage = ActiveStorage::Blob.service
  abort "Preview uploads need local disk storage" unless defined?(ActiveStorage::Service::DiskService) &&
    storage.is_a?(ActiveStorage::Service::DiskService)
end

# Development-only Rails routes include route inspection, mail previews and framework internals.
run lambda { |env|
  path = Rack::Utils.unescape_path(env.fetch("PATH_INFO"))
  if path.match?(%r{\A/+rails(?:/|\z)}i) && !path.start_with?("/rails/active_storage/")
    next [404, {}, []]
  end

  Rails.application.call(env)
}
Rails.application.load_server
