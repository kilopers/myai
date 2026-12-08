<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        // Справочник RDP-подключений для браузерного рабочего стола
        // (guacd + guacamole-common-js). Пароль — encrypted cast, в API
        // не отдаётся; nullable — бывают хосты с пустым паролем.
        Schema::create('rdp_connections', function (Blueprint $table) {
            $table->id();
            $table->foreignId('user_id')->constrained()->cascadeOnDelete();
            $table->string('name', 200);
            $table->string('host', 300);
            $table->unsignedSmallInteger('port')->default(3389);
            $table->string('login', 300);
            $table->string('domain', 200)->nullable();
            $table->text('password')->nullable();
            $table->text('note')->nullable();
            $table->timestamps();
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('rdp_connections');
    }
};
