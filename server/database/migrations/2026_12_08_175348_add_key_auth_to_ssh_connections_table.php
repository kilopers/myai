<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        // Авторизация по ключу (v1.10.1): приватный ключ и его парольная
        // фраза — encrypted cast, в API не отдаются. Если у подключения
        // нет ни пароля, ни ключа — фронт спрашивает пароль при входе
        // в терминал и шлёт его разово в теле POST .../session.
        Schema::table('ssh_connections', function (Blueprint $table) {
            $table->text('private_key')->nullable()->after('password');
            $table->text('key_passphrase')->nullable()->after('private_key');
        });
    }

    public function down(): void
    {
        Schema::table('ssh_connections', function (Blueprint $table) {
            $table->dropColumn(['private_key', 'key_passphrase']);
        });
    }
};
