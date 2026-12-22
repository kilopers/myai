<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        // Персистентные сессии (v1.12.0): сколько минут мост держит
        // upstream-сессию живой после ухода всех браузерных клиентов.
        // NULL/0 — прежнее поведение (сессия умирает вместе с вкладкой).
        Schema::table('ssh_connections', function (Blueprint $table) {
            $table->unsignedInteger('session_timeout')->nullable()->after('note');
        });
        Schema::table('rdp_connections', function (Blueprint $table) {
            $table->unsignedInteger('session_timeout')->nullable()->after('note');
        });
    }

    public function down(): void
    {
        Schema::table('ssh_connections', function (Blueprint $table) {
            $table->dropColumn('session_timeout');
        });
        Schema::table('rdp_connections', function (Blueprint $table) {
            $table->dropColumn('session_timeout');
        });
    }
};
